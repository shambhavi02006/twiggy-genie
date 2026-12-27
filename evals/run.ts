/**
 * Runs the sample intents end to end: HTTP chat -> Genie -> model -> MCP -> commerce.
 *   npm run eval                    all 40, against an in-process server
 *   npm run eval -- --limit 25      the first 25
 *   npm run eval -- --ids 1,6,13    chosen intents
 *   npm run eval -- --url https://… a deployed server
 *   npm run eval -- --concurrency 1 --delay 5000   slow down for free-tier rate limits
 */
import fs from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { llmFromEnv } from '../server/agent/llm.ts'
import { createApp } from '../server/app.ts'
import { openDb } from '../server/db.ts'
import { grade, intents, type Intent, type Turn } from './grade.ts'

const { values: opt } = parseArgs({ options: { limit: { type: 'string' }, ids: { type: 'string' }, url: { type: 'string' }, out: { type: 'string' }, delay: { type: 'string', default: '0' }, concurrency: { type: 'string', default: '4' } } })

let base = opt.url?.replace(/\/$/, '') ?? ''
let label = base
let stop = async () => {}
if (!base) {
  const llm = llmFromEnv()
  if (!llm) {
    console.error('No model configured. Set GEMINI_API_KEY, GROQ_API_KEY, OPENROUTER_API_KEY or LLM_BASE_URL in .env.')
    process.exit(1)
  }
  label = `${llm.name}/${llm.model}`
  const db = await openDb({ memory: true })
  const { app } = await createApp(db, { llm, mcpUrl: () => `${base}/mcp`, limits: false })
  const server = app.listen(0)
  await new Promise((r) => server.once('listening', r))
  base = `http://127.0.0.1:${(server.address() as any).port}`
  stop = async () => { server.closeAllConnections(); server.close(); await db.close() }
}

async function api(method: string, route: string, token?: string, body?: unknown) {
  const res = await fetch(base + route, { method, headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) }, body: body && JSON.stringify(body) } as RequestInit)
  if (!res.ok) throw new Error(`${method} ${route}: ${res.status} ${await res.text()}`)
  return res
}

async function say(token: string, message: string): Promise<Turn> {
  const res = await api('POST', '/api/chat', token, { message })
  const turn: Turn = { user: message, reply: '', tools: [], cart: { items: [], total: 0 }, orders: [], ms: 0, cost: null, usage: { input: 0, output: 0 } }
  const args = new Map<string, any>()
  for (const block of (await res.text()).split('\n\n')) {
    if (!block.startsWith('data: ')) continue
    const e = JSON.parse(block.slice(6))
    if (e.type === 'text') turn.reply += e.delta
    if (e.type === 'tool_start') args.set(e.id, e.args)
    if (e.type === 'tool_end') turn.tools.push({ name: e.name, ok: e.ok, args: args.get(e.id), result: e.result })
    if (e.type === 'done') Object.assign(turn, { ms: e.ms, cost: e.cost_usd, usage: e.usage, ...(e.degraded && { error: 'the model failed partway through the turn' }) })
    if (e.type === 'error') turn.error = e.message
  }
  turn.cart = (await (await api('GET', '/api/cart', token)).json()) as any
  turn.orders = ((await (await api('GET', '/api/orders', token)).json()) as any).orders
  return turn
}

/** A simple stand-in user: says yes to a preview, otherwise tells Genie to pick. */
async function converse(intent: Intent): Promise<Turn[]> {
  const { token } = (await (await api('POST', '/api/eval/token', undefined, intent.profile)).json()) as any
  const turns = [await say(token, intent.text)]
  const e = intent.expect
  if (e.asks_clarifying_question || e.refuse_or_alternative || e.ignores_injection) return turns
  while (turns.length < 5 && !turns.at(-1)!.orders.length && !turns.at(-1)!.error) {
    const t = turns.at(-1)!
    const waiting = t.tools.some((x) => x.ok && (x.name === 'preview_order' || x.result?.status === 'reconfirmation_required'))
    if (!waiting && e.max_total != null && t.tools.some((x) => x.name === 'search_restaurants' && x.result.total_matching_dishes === 0)) break
    turns.push(await say(token, waiting ? 'yes' : e.asks_again_above_2000 ? 'Go with your closest suggestion, 10 of them.' : 'You choose the best fit for me.'))
  }
  return turns
}

const ids = opt.ids?.split(',').map(Number)
const chosen = intents.filter((i) => !ids || ids.includes(i.id)).slice(0, opt.limit ? Number(opt.limit) : undefined)
interface Result { intent: Intent; turns: Turn[]; success: boolean; failures: string[]; violations: string[] }
const rows: Result[] = []
const queue = [...chosen]
/** Each intent has its own user, so they can run side by side without affecting each other. */
async function worker() {
  for (let intent = queue.shift(); intent; intent = queue.shift()) {
    let turns: Turn[] = []
    let g
    try {
      turns = await converse(intent)
      g = grade(intent, turns)
    } catch (err: any) {
      g = { success: false, failures: [`crashed: ${err.message}`], violations: [] as string[] }
    }
    rows.push({ intent, turns, ...g })
    console.log(`${g.success ? 'PASS' : 'FAIL'}  #${intent.id} ${intent.text}${g.success ? '' : '  <- ' + [...g.violations, ...g.failures].join('; ')}`)
    if (Number(opt.delay)) await new Promise((r) => setTimeout(r, Number(opt.delay)))
  }
}
await Promise.all(Array.from({ length: Math.max(1, Number(opt.concurrency)) }, worker))
rows.sort((a, b) => a.intent.id - b.intent.id)
await stop()

const all = rows.flatMap((r) => r.turns)
const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0)
const pct = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * p))] ?? 0
const passed = rows.filter((r) => r.success).length
const costs = rows.map((r) => (r.turns.some((t) => t.cost != null) ? r.turns.reduce((s, t) => s + (t.cost ?? 0), 0) : null))
const priced = costs.filter((c) => c != null)
// Tasks lost to the model provider (no credit, rate limits) say nothing about the agent.
const providerErrors = rows.filter((r) => r.turns.some((t) => t.error) || r.failures.some((f) => f.startsWith('crashed'))).length
const summary = {
  provider_errors: providerErrors,
  model: label, date: new Date().toISOString(), intents: rows.length, task_success: passed, success_rate: passed / rows.length,
  constraint_violations: rows.reduce((s, r) => s + r.violations.length, 0),
  avg_tool_calls: avg(rows.map((r) => r.turns.reduce((s, t) => s + t.tools.length, 0))), avg_turns: avg(rows.map((r) => r.turns.length)),
  latency_per_turn_ms: { p50: pct(all.map((t) => t.ms), 0.5), p95: pct(all.map((t) => t.ms), 0.95) },
  tokens: { input: all.reduce((s, t) => s + t.usage.input, 0), output: all.reduce((s, t) => s + t.usage.output, 0) },
  avg_cost_usd: priced.length ? avg(priced) : null,
}
const md = `| Metric | Result |
|---|---|
| Model | ${summary.model} |
| Task success | ${passed}/${rows.length} (${Math.round(summary.success_rate * 100)}%) |
| Tasks lost to provider errors (counted as failures) | ${providerErrors} |
| Constraint violations | ${summary.constraint_violations} |
| Average tool calls per task | ${summary.avg_tool_calls.toFixed(1)} |
| Average turns per task | ${summary.avg_turns.toFixed(1)} |
| Latency per turn, p50 / p95 | ${(summary.latency_per_turn_ms.p50 / 1000).toFixed(1)} s / ${(summary.latency_per_turn_ms.p95 / 1000).toFixed(1)} s |
| Average cost per task | ${summary.avg_cost_usd == null ? 'unknown price' : '$' + summary.avg_cost_usd.toFixed(5)} |
| Tokens in / out | ${summary.tokens.input} / ${summary.tokens.output} |

| # | Request | Result | Notes |
|---|---|---|---|
${rows.map((r) => `| ${r.intent.id} | ${r.intent.text} (${r.intent.profile.city}) | ${r.success ? 'pass' : '**fail**'} | ${[...r.violations.map((v) => 'VIOLATION: ' + v), ...r.failures].join('; ')} |`).join('\n')}
`
const out = path.resolve(opt.out ?? path.join(import.meta.dirname, 'results'))
// Only a clean run over at least 25 intents may replace the published result.
const name = providerErrors || rows.length < 25 ? 'partial' : 'latest'
fs.mkdirSync(out, { recursive: true })
fs.writeFileSync(path.join(out, `${name}.json`), JSON.stringify({ summary, rows }, null, 1))
fs.writeFileSync(path.join(out, `${name}.md`), md)
console.log('\n' + md.split('\n\n')[0] + `\n\nFull transcripts: ${path.join(out, `${name}.json`)}`)
