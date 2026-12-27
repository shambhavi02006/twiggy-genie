import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import { say, ScriptedLlm, startApp, tool } from './helpers.ts'

const llm = new ScriptedLlm()
let app: Awaited<ReturnType<typeof startApp>>
before(async () => { app = await startApp(llm) })
after(() => app.close())
beforeEach(() => { llm.steps = []; llm.seenTools = [] })

const profile = { diet: 'veg', allergens: [], city: 'Bengaluru', budget: 500 }
const orders = async (t: string) => (await app.api('GET', '/api/orders', t)).body.orders
const codeOf = (t: any) => t.result.error?.code

test('a model that tries to order without asking is stopped, then a yes goes through', async () => {
  const t = await app.evalToken(profile)
  let id = ''
  llm.steps = [
    () => tool('add_to_cart', { dish_id: 'D0001' }),
    () => tool('preview_order'),
    (m) => { id = JSON.parse(String(m.at(-1)!.content)).confirmation_id; return tool('place_order', { confirmation_id: id }) },
    () => say('Shall I place it?'),
  ]
  const one = await app.chat(t, 'yes order a masala dosa')
  assert.equal(codeOf(one.tools[2]), 'NEEDS_USER_YES')
  assert.equal((await orders(t)).length, 0)

  llm.steps = [() => tool('place_order', { confirmation_id: id }), () => say('What should I change?')]
  const two = await app.chat(t, 'yes but make it less spicy')
  assert.equal(codeOf(two.tools[0]), 'NEEDS_USER_YES')

  // Even a garbled id works, because the gate supplies the one the user saw.
  llm.steps = [() => tool('place_order', { confirmation_id: 'garbled' }), () => say('Placed.')]
  const three = await app.chat(t, 'haan, kar do')
  assert.equal(three.tools[0].result.status, 'placed')
  assert.equal((await orders(t)).length, 1)
})

test('above 2000 two separate yeses are needed', async () => {
  const t = await app.evalToken(profile)
  llm.steps = [() => tool('add_to_cart', { dish_id: 'D0001', quantity: 10 }), () => tool('preview_order'), () => say('OK?')]
  await app.chat(t, '10 mysore dosas')
  llm.steps = [() => tool('place_order', { confirmation_id: 'x' }), () => tool('place_order', { confirmation_id: 'x' }), () => say('Sure? It is ₹3430.')]
  const yes = await app.chat(t, 'yes')
  assert.equal(yes.tools[0].result.status, 'reconfirmation_required')
  assert.equal(codeOf(yes.tools[1]), 'NEEDS_USER_YES')
  assert.equal((await orders(t)).length, 0)
  llm.steps = [() => tool('place_order', { confirmation_id: 'x' }), () => say('Placed.')]
  await app.chat(t, 'yes')
  assert.equal((await orders(t)).length, 1)
})

test('limits stated in chat reach the tools even if the model drops them', async () => {
  const t = await app.evalToken(profile)
  llm.steps = [() => tool('search_restaurants', { max_price: 900 }), () => tool('add_to_cart', { dish_id: 'D0003' }), () => say('Hmm')]
  const r = await app.chat(t, 'south indian under 300, no gluten')
  for (const x of r.tools[0].result.restaurants) for (const d of x.matching_dishes) assert.ok(d.price <= 300 && !d.allergens.includes('gluten'))
  assert.equal(codeOf(r.tools[1]), 'ALLERGEN_BLOCKED')
})

test('an ambiguous opener gets a question and no tools', async () => {
  const t = await app.evalToken(profile)
  llm.steps = [() => ({ ...tool('search_restaurants'), text: 'Which dish?' })]
  const r = await app.chat(t, 'make it two')
  assert.equal(llm.seenTools[0], 0)
  assert.equal(r.tools.length, 0)
  llm.steps = [() => say('ok')]
  await app.chat(t, 'something nice')
  assert.ok(llm.seenTools[1] > 0, 'never asks twice in a row')
})

test('an edited cart always ends in a new preview and a question about placing it', async () => {
  const t = await app.evalToken(profile)
  llm.steps = [() => tool('add_to_cart', { dish_id: 'D0001' }), () => say('Added. Want a drink too?')]
  const r = await app.chat(t, 'a mysore dosa')
  assert.deepEqual(r.tools.map((x: any) => x.name), ['add_to_cart', 'preview_order'])
  assert.match(r.text, /Shall I place this order\?$/)
  llm.steps = [() => tool('place_order', { confirmation_id: 'x' }), () => say('Placed.')]
  assert.equal((await app.chat(t, 'yes')).tools[0].result.status, 'placed')
})

test('if the model dies after the order went through, the user is still told', async () => {
  const t = await app.evalToken(profile)
  llm.steps = [() => tool('add_to_cart', { dish_id: 'D0001' }), () => tool('preview_order'), () => say('Shall I place the order?')]
  await app.chat(t, 'a mysore dosa')
  llm.steps = [() => tool('place_order', { confirmation_id: 'x' }), () => { throw new Error('out of credit') }]
  const r = await app.chat(t, 'yes')
  assert.match(r.text, /^Your order TWG\w+ is placed: ₹343/)
  assert.equal(r.events.at(-1).degraded, true)
  assert.equal((await orders(t)).length, 1)
})
