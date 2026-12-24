import type { AddressInfo } from 'node:net'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { Completion, Llm, Message } from '../server/agent/llm.ts'
import { createApp } from '../server/app.ts'
import { openDb } from '../server/db.ts'

/** A model that follows a script, so agent tests check our code and not a provider. */
export class ScriptedLlm implements Llm {
  name = 'scripted'
  model = 'scripted'
  steps: ((messages: Message[]) => Partial<Completion>)[] = []
  seenTools: number[] = []
  cost() { return 0 }
  async complete(messages: Message[], tools: unknown[], onText: (d: string) => void): Promise<Completion> {
    this.seenTools.push(tools.length)
    const out = { text: '', toolCalls: [], usage: { input: 10, output: 5 }, ...(this.steps.shift()?.(messages) ?? { text: 'ok' }) }
    if (out.text) onText(out.text)
    return out
  }
}
let n = 0
export const tool = (name: string, args: object = {}) => ({ toolCalls: [{ id: `c${++n}`, type: 'function' as const, function: { name, arguments: JSON.stringify(args) } }] })
export const say = (text: string) => ({ text })

export async function startApp(llm: Llm | null = null) {
  const db = await openDb({ memory: true })
  let base = ''
  const built = await createApp(db, { llm, mcpUrl: () => `${base}/mcp`, limits: false })
  const server = built.app.listen(0)
  await new Promise((r) => server.once('listening', r))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

  const api = async (method: string, path: string, token?: string, body?: unknown) => {
    const res = await fetch(base + path, {
      method, headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) }, body: body === undefined ? undefined : JSON.stringify(body),
    })
    return { status: res.status, headers: res.headers, body: (await res.json()) as any }
  }
  const evalToken = async (profile: object) => (await api('POST', '/api/eval/token', undefined, profile)).body.token as string
  const clients: Client[] = []
  const mcp = async (token: string) => {
    const client = new Client({ name: 'test', version: '1' })
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }))
    await client.listTools() // caches output schemas, so every result below is validated
    clients.push(client)
    return async (name: string, args: Record<string, unknown> = {}) => {
      const r: any = await client.callTool({ name, arguments: args })
      let data: any
      try { data = JSON.parse(r.content[0].text) } catch { data = { error: { code: 'SCHEMA', message: r.content[0].text } } }
      return { isError: !!r.isError, data, code: data.error?.code as string | undefined }
    }
  }
  const chat = async (token: string, message: string) => {
    const res = await fetch(`${base}/api/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ message }) })
    const events = (await res.text()).split('\n\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)))
    return { events, text: events.filter((e) => e.type === 'text').map((e) => e.delta).join(''), tools: events.filter((e) => e.type === 'tool_end') }
  }
  const close = async () => {
    for (const c of clients) await c.close()
    server.closeAllConnections()
    server.close()
    await db.close()
  }
  return { ...built, db, base, api, evalToken, mcp, chat, close }
}
