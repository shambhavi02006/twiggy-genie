import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { Db } from '../db.ts'
import type { User } from '../domain/users.ts'
import { DomainError } from '../domain/errors.ts'
import type { Llm, Message, Tool } from './llm.ts'
import { decide, isClearYes, liftsBudget, statedAllergens, statedBudget, statedDiet } from './policy.ts'
import { systemPrompt } from './prompt.ts'

export type AgentEvent =
  | { type: 'text'; delta: string }
  | { type: 'tool_start'; id: string; name: string; args: Record<string, unknown> }
  | { type: 'tool_end'; id: string; name: string; ok: boolean; ms: number; result: any }
  | { type: 'done'; usage: { input: number; output: number }; cost_usd: number | null; tool_calls: number; ms: number }

interface ChatState {
  turn: number
  /** The preview the user has been shown, and the turn it appeared in. */
  pending?: { id: string; turn: number }
  askedLastTurn?: boolean
  allergens?: string[]
  diet?: 'veg' | 'jain' | 'eggetarian' | 'nonveg'
  budget?: number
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
      user, cart, decision, budget, clearYes, awaitingYes: !!pending, allergens: [...new Set([...user.allergens, ...allergens])],
      now: new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'long', hour: 'numeric', minute: '2-digit' }),
    })
    const tools: Tool[] = decision.mode === 'ask' ? [] : (await mcp.listTools()).tools.map((t) => ({
      type: 'function', function: { name: t.name, description: t.description, parameters: simplify(t.inputSchema) },
    }))
    messages.push({ role: 'user', content: text })
    const usage = { input: 0, output: 0 }
    let toolCount = 0
    let reply = ''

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
      if (out.ok && ['add_to_cart', 'update_cart_item'].includes(name)) pending = undefined
      if (out.ok && name === 'preview_order') pending = { id: out.result.confirmation_id, turn }
      if (name === 'place_order') {
        pending = out.result.status === 'reconfirmation_required' ? { id: out.result.confirmation_id, turn } : undefined
        if (out.result.status === 'placed') budget = undefined
      }
      return out
    }

    for (let step = 0; step < MAX_STEPS; step++) {
      const lastStep = step === MAX_STEPS - 1
      const out = await this.llm.complete([{ role: 'system', content: system }, ...lastTurns(messages, HISTORY_TURNS)],
        lastStep ? [] : tools, (delta) => emit({ type: 'text', delta }), signal)
      usage.input += out.usage.input
      usage.output += out.usage.output
      const calls = tools.length && !lastStep ? out.toolCalls : []
      messages.push({ role: 'assistant', content: out.text || (calls.length ? null : 'Sorry, I lost my train of thought. Could you say that again?'), ...(calls.length && { tool_calls: calls }) })
      reply = out.text
      if (!calls.length) {
        if (!out.text) emit({ type: 'text', delta: 'Sorry, I lost my train of thought. Could you say that again?' })
        break
      }
      if (out.text) emit({ type: 'text', delta: '\n\n' })
      // One at a time: these calls change the same cart, so order matters.
      for (const c of calls) {
        toolCount++
        let args: Record<string, unknown> | undefined
        try { args = JSON.parse(c.function.arguments || '{}') } catch { /* reported to the model below */ }
        emit({ type: 'tool_start', id: c.id, name: c.function.name, args: args ?? {} })
        const t0 = performance.now()
        const r = args
          ? await execute(c.function.name, args)
          : { ok: false, result: { error: { code: 'BAD_ARGUMENTS', message: 'Arguments were not valid JSON.' } } }
        emit({ type: 'tool_end', id: c.id, name: c.function.name, ok: r.ok, ms: Math.round(performance.now() - t0), result: r.result })
        messages.push({ role: 'tool', tool_call_id: c.id, content: JSON.stringify(r.result) })
      }
    }

    const next: ChatState = {
      turn, pending, allergens, diet: lastingDiet, budget,
      askedLastTurn: decision.mode === 'ask' || (toolCount === 0 && reply.includes('?')),
    }
    await this.db.query(
      `INSERT INTO chats (user_id, messages, state) VALUES ($1,$2::jsonb,$3::jsonb)
       ON CONFLICT (user_id) DO UPDATE SET messages=excluded.messages, state=excluded.state`,
      [user.id, JSON.stringify(lastTurns(messages, 40)), JSON.stringify(next)])
    emit({ type: 'done', usage, cost_usd: this.llm.cost(usage), tool_calls: toolCount, ms: Math.round(performance.now() - started) })
  }
}
