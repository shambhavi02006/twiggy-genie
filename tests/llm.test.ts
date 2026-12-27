import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { llmFromEnv } from '../server/agent/llm.ts'

const realFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = realFetch })
const keys = { OPENROUTER_API_KEY: 'a', GROQ_API_KEY: 'b' } as NodeJS.ProcessEnv
const answer = () => new Response(
  'data: {"choices":[{"index":0,"delta":{"content":"hello"}}]}\n\ndata: {"choices":[],"usage":{"prompt_tokens":1000000,"completion_tokens":0}}\n\ndata: [DONE]\n\n',
  { headers: { 'Content-Type': 'text/event-stream' } })

test('out of credit on one provider moves on to the next, and is priced as the one that answered', async () => {
  const hosts: string[] = []
  globalThis.fetch = async (url: any) => {
    hosts.push(new URL(String(url.url ?? url)).host)
    return hosts.length === 1 ? Response.json({ error: { message: 'no credit' } }, { status: 402 }) : answer()
  }
  const llm = llmFromEnv(keys)!
  const out = await llm.complete([{ role: 'user', content: 'hi' }], [], () => {})
  assert.deepEqual(hosts, ['openrouter.ai', 'api.groq.com'])
  assert.equal(out.text, 'hello')
  assert.equal(llm.cost(out.usage), 0.33)
})

test('a bad request is not hidden by trying elsewhere', async () => {
  let calls = 0
  globalThis.fetch = async () => { calls++; return Response.json({ error: { message: 'bad' } }, { status: 400 }) }
  await assert.rejects(llmFromEnv(keys)!.complete([{ role: 'user', content: 'hi' }], [], () => {}))
  assert.equal(calls, 1)
})
