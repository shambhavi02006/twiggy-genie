import fs from 'node:fs'
import path from 'node:path'
import express, { type NextFunction, type Request, type Response } from 'express'
import { rateLimit } from 'express-rate-limit'
import { z } from 'zod'
import { Genie, type AgentEvent } from './agent/agent.ts'
import type { Llm, Message } from './agent/llm.ts'
import { config, MAX_QUANTITY } from './config.ts'
import type { Db } from './db.ts'
import { Catalog } from './domain/catalog.ts'
import { DomainError } from './domain/errors.ts'
import { CITIES } from './domain/geo.ts'
import { Groups } from './domain/groups.ts'
import { LABELLED_ALLERGENS } from './domain/guardrails.ts'
import { Orders, type LiveEvent } from './domain/orders.ts'
import { suggestionsFor } from './domain/suggestions.ts'
import { Users, type User } from './domain/users.ts'
import { handleMcp } from './mcp.ts'

declare global {
  namespace Express { interface Request { user?: User; token?: string } }
}

const budget = z.coerce.number().int().positive().max(100_000).nullish()
const profileBody = z.object({
  diet: z.string(), allergens: z.array(z.string().max(40)).max(30).default([]),
  city: z.string().max(60).optional(), area: z.string().max(60).optional(), address: z.string().max(200).optional(), budget,
})
const signupBody = profileBody.extend({ name: z.string().trim().min(1).max(60), email: z.email().max(200), password: z.string().min(8, 'Use at least 8 characters.').max(200) })
const loginBody = z.object({ email: z.string().max(200), password: z.string().max(200) })
const num = z.coerce.number()
const flag = z.enum(['true', 'false']).transform((v) => v === 'true')
const searchQuery = z.object({
  query: z.string().max(200), cuisine: z.string().max(50), veg_only: flag, include_closed: flag,
  max_price: num, min_rating: num, max_eta_minutes: num, min_spice: num, max_spice: num,
  sort_by: z.enum(['best', 'price', 'rating', 'eta']), limit: num.int().min(1).max(50),
}).partial()

const COOKIE = 'twiggy_session'

function bearer(req: Request) {
  return req.headers.authorization?.match(/^Bearer\s+(\S+)$/i)?.[1]
}
function cookie(req: Request) {
  return req.headers.cookie?.split(/;\s*/).find((c) => c.startsWith(COOKIE + '='))?.slice(COOKIE.length + 1)
}
function openSse(res: Response) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' })
  const beat = setInterval(() => res.write(': ping\n\n'), 20_000)
  res.on('close', () => clearInterval(beat))
  return (data: unknown) => { if (!res.writableEnded) res.write(`data: ${JSON.stringify(data)}\n\n`) }
}

export async function createApp(db: Db, opts: { llm: Llm | null; mcpUrl: () => string; limits?: boolean }) {
  const catalog = await Catalog.load(db)
  const users = new Users(db)
  const orders = new Orders(db, catalog)
  const groups = new Groups(db, catalog, orders)
  const genie = opts.llm && { get: () => (instance ??= new Genie(db, opts.llm!, opts.mcpUrl())) }
  let instance: Genie | undefined

  const app = express()
  app.disable('x-powered-by')
  app.set('trust proxy', config.trustProxy)
  app.use((_req, res, next) => {
    res.set({ 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', 'X-Frame-Options': 'DENY' })
    next()
  })
  app.use(express.json({ limit: '200kb' }))

  const limit = (max: number, byUser = false) => rateLimit({
    windowMs: 60_000, limit: max, standardHeaders: true, legacyHeaders: false, skip: () => opts.limits === false,
    ...(byUser && { keyGenerator: (req: Request) => req.user!.id }),
    message: { error: { code: 'RATE_LIMITED', message: 'Too many requests. Try again in a minute.' } },
  })
  const auth = async (req: Request, res: Response, next: NextFunction) => {
    req.token = bearer(req) ?? cookie(req)
    req.user = (await users.byToken(req.token)) ?? undefined
    if (!req.user) return void res.status(401).json({ error: { code: 'UNAUTHENTICATED', message: 'Log in first.' } })
    next()
  }
  const startSession = async (res: Response, user: User) => {
    res.cookie(COOKIE, await users.issueToken(user.id, 'session'), { httpOnly: true, sameSite: 'lax', secure: config.production, maxAge: 30 * 86_400_000 })
  }

  app.get('/healthz', (_req, res) => void res.json({ ok: true, agent: opts.llm ? `${opts.llm.name}/${opts.llm.model}` : null }))

  // ---------- MCP ----------
  app.use('/mcp', (req, res, next) => {
    // Bearer-only (cookies are ignored here), so allowing any origin exposes nothing.
    res.set({
      'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'POST, GET, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type, Accept, Mcp-Protocol-Version, Mcp-Session-Id', 'Access-Control-Expose-Headers': 'WWW-Authenticate',
    })
    if (req.method === 'OPTIONS') return void res.sendStatus(204)
    next()
  })
  app.all('/mcp', async (req, res) => {
    const user = await users.byToken(bearer(req))
    if (!user) return void res.status(401).set('WWW-Authenticate', 'Bearer realm="twiggy"').json({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Send a valid Twiggy token as "Authorization: Bearer <token>".' } })
    if (req.method !== 'POST') return void res.status(405).set('Allow', 'POST').json({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'This server is stateless: use POST.' } })
    await handleMcp(req, res, user, catalog, orders)
  })

  // ---------- accounts ----------
  app.post('/api/eval/token', limit(120), async (req, res) => {
    const user = await users.create({ ...profileBody.parse(req.body ?? {}), name: 'Eval user' })
    res.json({ token: await users.issueToken(user.id, 'eval', 7) })
  })
  app.get('/api/meta', (_req, res) => void res.json({
    cities: Object.fromEntries(Object.entries(CITIES).map(([c, a]) => [c, Object.keys(a)])), allergens: LABELLED_ALLERGENS, agent: !!opts.llm,
  }))
  app.post('/api/signup', limit(20), async (req, res) => {
    const user = await users.create(signupBody.parse(req.body))
    await startSession(res, user)
    res.status(201).json({ user })
  })
  app.post('/api/login', limit(20), async (req, res) => {
    const { email, password } = loginBody.parse(req.body)
    const user = await users.login(email, password)
    await startSession(res, user)
    res.json({ user })
  })
  app.post('/api/logout', async (req, res) => {
    const token = cookie(req)
    if (token) await users.revoke(token)
    res.clearCookie(COOKIE).json({ ok: true })
  })
  app.get('/api/me', auth, (req, res) => void res.json({ user: req.user }))
  app.put('/api/me', auth, async (req, res) => void res.json({ user: await users.updateProfile(req.user!.id, profileBody.parse(req.body)) }))
  app.post('/api/mcp-token', auth, async (req, res) => {
    const base = config.publicUrl || `${req.protocol}://${req.get('host')}`
    res.json({ token: await users.issueToken(req.user!.id, 'mcp', 90), url: `${base.replace(/\/$/, '')}/mcp` })
  })

  // ---------- commerce ----------
  app.get('/api/restaurants', auth, (req, res) => void res.json(catalog.search(req.user!, searchQuery.parse(req.query))))
  app.get('/api/restaurants/:id/menu', auth, (req, res) => void res.json(catalog.menu(req.user!, String(req.params.id))))
  app.get('/api/cart', auth, async (req, res) => void res.json(await orders.cart(req.user!)))
  app.post('/api/cart/items', auth, async (req, res) => {
    const body = z.object({ dish_id: z.string(), quantity: z.number().int().optional(), replace_cart: z.boolean().optional() }).parse(req.body)
    res.json(await orders.add(req.user!, body))
  })
  app.put('/api/cart/items/:dishId', auth, async (req, res) => {
    const { quantity } = z.object({ quantity: z.number().int().min(0).max(MAX_QUANTITY) }).parse(req.body)
    res.json(await orders.setQuantity(req.user!, String(req.params.dishId), quantity))
  })
  app.post('/api/orders/preview', auth, async (req, res) => void res.json(await orders.preview(req.user!)))
  app.post('/api/orders', auth, async (req, res) => {
    const { confirmation_id } = z.object({ confirmation_id: z.string() }).parse(req.body)
    const out = await orders.place(req.user!, confirmation_id)
    res.status(out.order_placed ? 201 : 409).json(out)
  })
  app.get('/api/orders', auth, async (req, res) => void res.json({ orders: await orders.list(req.user!) }))
  app.get('/api/orders/:id', auth, async (req, res) => void res.json(await orders.track(req.user!, String(req.params.id))))
  app.post('/api/orders/:id/cancel', auth, async (req, res) => void res.json(await orders.cancel(req.user!, String(req.params.id))))
  app.get('/api/suggestions', auth, async (req, res) => {
    const [usual] = await orders.usual(req.user!)
    const s = await suggestionsFor(req.user!)
    if (usual?.orderable) s.prompts.unshift(`My usual from ${usual.restaurant_name}`)
    res.json({ ...s, prompts: s.prompts.slice(0, 3) })
  })

  app.get('/api/events', auth, (req, res) => {
    const send = openSse(res)
    const listener = (e: LiveEvent) => send(e)
    orders.events.on(req.user!.id, listener)
    res.on('close', () => orders.events.off(req.user!.id, listener))
  })

  // ---------- group orders ----------
  app.post('/api/group', auth, async (req, res) => void res.json(await groups.create(req.user!)))
  app.get('/api/group/:code', limit(120), async (req, res) => void res.json(await groups.view(String(req.params.code))))
  app.post('/api/group/:code/items', limit(30), async (req, res) => {
    const body = z.object({ name: z.string().trim().min(1).max(30), dish_id: z.string(), quantity: z.number().int().min(1).max(10) }).parse(req.body)
    res.json(await groups.add(String(req.params.code), body))
  })

  // ---------- Genie ----------
  const requireGenie = () => {
    if (!genie) throw new DomainError('NO_LLM', 'Genie has no language model configured. Set an API key on the server.', undefined, 503)
    return genie.get()
  }
  app.get('/api/chat', auth, async (req, res) => {
    if (!genie) return void res.json({ messages: [] })
    const { messages } = await genie.get().history(req.user!.id)
    res.json({ messages: toDisplay(messages) })
  })
  app.delete('/api/chat', auth, async (req, res) => {
    await requireGenie().reset(req.user!.id)
    res.json({ ok: true })
  })
  app.post('/api/chat', auth, limit(30, true), async (req, res) => {
    const { message } = z.object({ message: z.string().trim().min(1).max(2000) }).parse(req.body)
    const agent = requireGenie()
    const send = openSse(res)
    // If the browser goes away the turn still finishes, so history and cart stay consistent.
    try {
      await agent.turn(req.user!, req.token!, message, (e: AgentEvent) => send(e))
    } catch (err: any) {
      if (!(err instanceof DomainError)) console.error('chat turn failed', err?.status ?? '', err?.message)
      send({ type: 'error', message: err instanceof DomainError ? err.message : err?.status === 429
        ? 'The language model is rate limited right now. Try again in a minute.' : 'Genie could not finish that. Your cart is unchanged by the failure; please try again.' })
    }
    res.end()
  })

  // ---------- web app ----------
  if (fs.existsSync(config.webDir)) {
    app.use(express.static(config.webDir))
    app.get(/^\/(?!api\/|mcp)/, (_req, res) => void res.sendFile(path.join(config.webDir, 'index.html')))
  }
  app.use((_req, res) => void res.status(404).json({ error: { code: 'NOT_FOUND', message: 'No such route.' } }))
  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) return void res.end()
    if (err instanceof DomainError) return void res.status(err.status).json({ error: { code: err.code, message: err.message, details: err.details } })
    if (err instanceof z.ZodError) return void res.status(400).json({ error: { code: 'INVALID_INPUT', message: err.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join(' ') } })
    if (err?.type === 'entity.parse.failed') return void res.status(400).json({ error: { code: 'INVALID_JSON', message: 'The body is not valid JSON.' } })
    console.error(err)
    res.status(500).json({ error: { code: 'INTERNAL', message: 'Something went wrong.' } })
  })

  return { app, orders, catalog, users }
}

/** Stored model messages, reduced to what the chat window needs. */
function toDisplay(messages: Message[]) {
  const out: any[] = []
  const calls = new Map<string, any>()
  for (const m of messages) {
    if (m.role === 'user') out.push({ role: 'user', text: m.content, tools: [] })
    else if (m.role === 'assistant') {
      let last = out.at(-1)
      if (last?.role !== 'assistant') out.push((last = { role: 'assistant', text: '', tools: [] }))
      if (m.content) last.text += (last.text ? '\n\n' : '') + m.content
      for (const c of (m.tool_calls ?? []) as any[]) {
        let args = {}
        try { args = JSON.parse(c.function.arguments || '{}') } catch { /* show no arguments */ }
        const t = { id: c.id, name: c.function.name, args, ok: true, result: null }
        calls.set(c.id, t)
        last.tools.push(t)
      }
    } else if (m.role === 'tool') {
      const t = calls.get(m.tool_call_id)
      if (t) { t.result = JSON.parse(String(m.content)); t.ok = !t.result.error }
    }
  }
  return out
}
