import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { Db } from '../db.ts'
import type { User } from '../domain/users.ts'
import { DomainError } from '../domain/errors.ts'
import type { Completion, Llm, Message, Tool, ToolCall, Usage } from './llm.ts'
import { asksToPlace, decide, isClearYes, type Language, liftsBudget, PLACE_QUESTION, replyLanguage, statedAllergens, statedBudget, statedDiet } from './policy.ts'
import { systemPrompt } from './prompt.ts'

export type AgentEvent =
  | { type: 'text'; delta: string }
  | { type: 'tool_start'; id: string; name: string; args: Record<string, unknown> }
  | { type: 'tool_end'; id: string; name: string; ok: boolean; ms: number; result: any }
  | { type: 'done'; usage: Usage; cost_usd: number | null; tool_calls: number; ms: number; /** The model failed partway and code finished the turn */ degraded: boolean }

interface ChatState {
  turn: number
  /** The preview the user has been shown, and the turn it appeared in. */
  pending?: { id: string; turn: number }
  askedLastTurn?: boolean
  allergens?: string[]
  diet?: 'veg' | 'jain' | 'eggetarian' | 'nonveg'
  budget?: number
  language?: Language
}

const MAX_STEPS = 10
const HISTORY_TURNS = 12

/** Providers differ in which JSON Schema keywords they accept; send the common subset. */
function simplify(schema: any): any {
  if (Array.isArray(schema)) return schema.map(simplify)
  if (!schema || typeof schema !== 'object') return schema
  return Object.fromEntries(Object.entries(schema)
    .filter(([k]) => !['$schema', 'additionalProperties', 'exclusiveMinimum', 'maxLength'].includes(k))
    .map(([k, v]) => [k, simplify(v)]))
}

/** Some models fill unused optional arguments with null, and some providers then reject the call. */
function allowNull(schema: any): any {
  const required = new Set(schema.required ?? [])
  return { ...schema, properties: Object.fromEntries(Object.entries<any>(schema.properties ?? {}).map(([k, v]) =>
    [k, required.has(k) ? v : { ...v, type: [v.type, 'null'], ...(v.enum && { enum: [...v.enum, null] }) }])) }
}
const dropNulls = (args: Record<string, unknown>) => Object.fromEntries(Object.entries(args).filter(([, v]) => v !== null))

function lastTurns(messages: Message[], n: number): Message[] {
  const starts = messages.flatMap((m, i) => (m.role === 'user' ? [i] : []))
  return starts.length > n ? messages.slice(starts.at(-n)) : messages
}

export class Genie {
  db: Db
  llm: Llm
  mcpUrl: string
  private busy = new Set<string>()

  constructor(db: Db, llm: Llm, mcpUrl: string) {
    this.db = db
    this.llm = llm
    this.mcpUrl = mcpUrl
  }

  async history(userId: string): Promise<{ messages: Message[]; state: ChatState }> {
    const [row] = await this.db.query('SELECT messages, state FROM chats WHERE user_id=$1', [userId])
    return { messages: row?.messages ?? [], state: { turn: 0, ...row?.state } }
  }
  async reset(userId: string) {
    await this.db.query('DELETE FROM chats WHERE user_id=$1', [userId])
  }

  async turn(user: User, token: string, text: string, emit: (e: AgentEvent) => void, signal?: AbortSignal) {
    if (this.busy.has(user.id)) throw new DomainError('BUSY', 'Genie is still answering your last message.', undefined, 409)
    this.busy.add(user.id)
    // Genie is an ordinary MCP client: same endpoint, same bearer token, same rules as anyone else.
    const mcp = new Client({ name: 'genie-web', version: '1.0.0' })
    try {
      await mcp.connect(new StreamableHTTPClientTransport(new URL(this.mcpUrl), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }))
      await this.run(mcp, user, text, emit, signal)
    } finally {
      this.busy.delete(user.id)
      await mcp.close().catch(() => {})
    }
  }

  private async run(mcp: Client, user: User, text: string, emit: (e: AgentEvent) => void, signal?: AbortSignal) {
    const started = performance.now()
    const { messages, state } = await this.history(user.id)
    const turn = state.turn + 1

    // Constraints the user states in chat are extracted here and applied to tool calls below, so
    // they hold even if the model forgets them.
    const allergens = [...new Set([...(state.allergens ?? []), ...statedAllergens(text)])]
    // "I am vegetarian" holds for the chat; "a veg dinner" only for this message.
    const dietNow = statedDiet(text)
    const lastingDiet = dietNow && /\b(i am|i'm|im|main|we are|we're)\b/i.test(text) ? dietNow : state.diet
    const diet = dietNow ?? lastingDiet
    let budget = statedBudget(text) ?? (liftsBudget(text) ? undefined : state.budget)
    const clearYes = isClearYes(text)
    let pending = state.pending
    let edited = false
    const language = replyLanguage(text, state.language)

    const call = async (name: string, args: Record<string, unknown>) => {
      const r: any = await mcp.callTool({ name, arguments: args })
      const raw = r.content?.[0]?.text ?? '{}'
      let result: any
      try { result = JSON.parse(raw) } catch { result = { error: { code: 'BAD_ARGUMENTS', message: raw } } }
      return { ok: !r.isError, result }
    }
    const cart = (await call('view_cart', {})).result
    const decision = decide(text, { cartEmpty: !cart.items?.length, hasHistory: messages.length > 0, askedLastTurn: !!state.askedLastTurn })

    const system = systemPrompt({
      user, cart, decision, budget, clearYes, language, awaitingYes: !!pending, allergens: [...new Set([...user.allergens, ...allergens])],
      now: new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'long', hour: 'numeric', minute: '2-digit' }),
    })
    const tools: Tool[] = decision.mode === 'ask' ? [] : (await mcp.listTools()).tools.map((t) => ({
      type: 'function', function: { name: t.name, description: t.description, parameters: this.llm.nullableOptionals ? allowNull(simplify(t.inputSchema)) : simplify(t.inputSchema) },
    }))
    messages.push({ role: 'user', content: text })
    const usage: Usage = { input: 0, output: 0 }
    let toolCount = 0
    let reply = ''
    let degraded = false
    let placed: { order_id: string; total: number; restaurant_name: string } | undefined

    /** The gate in front of place_order: a clear yes, to a preview from an earlier turn. */
    const execute = async (name: string, args: Record<string, unknown>) => {
      if (name === 'place_order') {
        if (!pending || pending.turn >= turn || !clearYes)
          return { ok: false, result: { error: { code: 'NEEDS_USER_YES', message: 'The user has not said yes to a preview they have seen. Show the preview and ask; do not retry this turn.' } } }
        args = { confirmation_id: pending.id }
      }
      if (name === 'search_restaurants' || name === 'add_to_cart')
        args = { ...args, exclude_allergens: [...new Set([...((args.exclude_allergens as string[]) ?? []), ...allergens])] }
      if (name === 'search_restaurants') {
        if (diet) args.diet = diet
        if (budget) args.max_price = Math.min(Number(args.max_price ?? budget), budget)
      }
      if (name === 'preview_order' && budget) args = { max_total: budget }
      const out = await call(name, args)
      if (out.ok && ['add_to_cart', 'update_cart_item'].includes(name)) { pending = undefined; edited = out.result.items.length > 0 }
      if (out.ok && name === 'preview_order') { pending = { id: out.result.confirmation_id, turn }; edited = false }
      if (name === 'place_order') {
        pending = out.result.status === 'reconfirmation_required' ? { id: out.result.confirmation_id, turn } : undefined
        if (out.result.status === 'placed') { budget = undefined; placed = out.result.order }
      }
      return out
    }

    const runTool = async (c: ToolCall) => {
      toolCount++
      let args: Record<string, unknown> | undefined
      try { args = dropNulls(JSON.parse(c.function.arguments || '{}')) } catch { /* reported to the model below */ }
      emit({ type: 'tool_start', id: c.id, name: c.function.name, args: args ?? {} })
      const t0 = performance.now()
      const r = args
        ? await execute(c.function.name, args)
        : { ok: false, result: { error: { code: 'BAD_ARGUMENTS', message: 'Arguments were not valid JSON.' } } }
      emit({ type: 'tool_end', id: c.id, name: c.function.name, ok: r.ok, ms: Math.round(performance.now() - t0), result: r.result })
      messages.push({ role: 'tool', tool_call_id: c.id, content: JSON.stringify(r.result) })
    }

    for (let step = 0; step < MAX_STEPS; step++) {
      const lastStep = step === MAX_STEPS - 1
      let out: Completion
      try {
        out = await this.llm.complete([{ role: 'system', content: system }, ...lastTurns(messages, HISTORY_TURNS)],
          lastStep ? [] : tools, (delta) => emit({ type: 'text', delta }), signal)
      } catch (err: any) {
        // Nothing has happened yet: report a plain failure. Otherwise tools have already run, and
        // the user must hear what they did, above all if an order was placed.
        if (!toolCount) throw err
        console.error('model failed mid-turn', err?.status ?? '', err?.message)
        degraded = true
        reply = placed ? `Your order ${placed.order_id} is placed: ₹${placed.total} from ${placed.restaurant_name}.`
          : 'I lost my connection partway through. Your cart shows where things stand; please tell me again what you would like.'
        emit({ type: 'text', delta: reply })
        messages.push({ role: 'assistant', content: reply })
        break
      }
      usage.input += out.usage.input
      usage.output += out.usage.output
      if (out.usage.cost != null) usage.cost = (usage.cost ?? 0) + out.usage.cost
      const calls = tools.length && !lastStep ? out.toolCalls : []
      messages.push({ role: 'assistant', content: out.text || (calls.length ? null : 'Sorry, I lost my train of thought. Could you say that again?'), ...(calls.length && { tool_calls: calls }) })
      reply = out.text
      if (!calls.length) {
        if (!out.text) emit({ type: 'text', delta: 'Sorry, I lost my train of thought. Could you say that again?' })
        break
      }
      if (out.text) emit({ type: 'text', delta: '\n\n' })
      // One at a time: these calls change the same cart, so order matters.
      for (const c of calls) await runTool(c)
    }

    const append = (more: string) => {
      emit({ type: 'text', delta: more })
      const last = messages.at(-1)!
      last.content = `${last.content ?? ''}${more}`
      reply += more
    }
    if (decision.mode === 'ask' && !reply.includes('?')) append('?')
    // A changed cart always ends in a fresh preview, whether or not the model asked for one.
    if (edited) {
      const answer = messages.pop()!
      const c: ToolCall = { id: `auto_${turn}`, type: 'function', function: { name: 'preview_order', arguments: '{}' } }
      messages.push({ role: 'assistant', content: null, tool_calls: [c] })
      await runTool(c)
      messages.push(answer)
    }
    // A later "yes" must mean "place it", so that has to be the question on the table.
    if (pending?.turn === turn && !asksToPlace(reply)) append(`\n\n${PLACE_QUESTION[language]}`)

    const next: ChatState = {
      turn, pending, allergens, diet: lastingDiet, budget, language,
      askedLastTurn: decision.mode === 'ask' || (toolCount === 0 && reply.includes('?')),
    }
    await this.db.query(
      `INSERT INTO chats (user_id, messages, state) VALUES ($1,$2::jsonb,$3::jsonb)
       ON CONFLICT (user_id) DO UPDATE SET messages=excluded.messages, state=excluded.state`,
      [user.id, JSON.stringify(lastTurns(messages, 40)), JSON.stringify(next)])
    emit({ type: 'done', usage, cost_usd: this.llm.cost(usage), tool_calls: toolCount, ms: Math.round(performance.now() - started), degraded })
  }
}
