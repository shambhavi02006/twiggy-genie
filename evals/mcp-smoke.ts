/** Walks the whole order flow with the official MCP client: npm run smoke:mcp -- [base url] */
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

const base = (process.argv[2] ?? `http://localhost:${process.env.PORT || 3000}`).replace(/\/$/, '')
const res = await fetch(`${base}/api/eval/token`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 500 }),
})
const { token } = (await res.json()) as { token: string }
const client = new Client({ name: 'smoke', version: '1.0.0' })
await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }))
console.log('tools:', (await client.listTools()).tools.map((t) => t.name).join(', '))
const call = async (name: string, args = {}) => {
  const r: any = await client.callTool({ name, arguments: args })
  console.log(`\n${name} ${JSON.stringify(args)}${r.isError ? '  [refused]' : ''}\n  ${r.content[0].text.slice(0, 300)}`)
  return r.structuredContent
}
await call('search_restaurants', { query: 'spicy', max_price: 300, max_eta_minutes: 30 })
await call('add_to_cart', { dish_id: 'D0002' })
await call('add_to_cart', { dish_id: 'D0001' })
await call('place_order', { confirmation_id: 'conf_guess' })
const { confirmation_id } = await call('preview_order')
const { order } = await call('place_order', { confirmation_id })
await call('track_order', { order_id: order.order_id })
await call('cancel_order', { order_id: order.order_id })
await client.close()
