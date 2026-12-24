import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { startApp } from './helpers.ts'

let app: Awaited<ReturnType<typeof startApp>>
before(async () => { app = await startApp() })
after(() => app.close())

const veg = { diet: 'veg', allergens: [], city: 'Bengaluru', budget: 500 }

test('the eval contract: R001, D0001, preview, place, track, cancel', async () => {
  const call = await app.mcp(await app.evalToken(veg))
  const menu = await call('get_menu', { restaurant_id: 'R001' })
  assert.equal(menu.data.dishes.length, 25)
  const cart = await call('add_to_cart', { dish_id: 'D0001' })
  assert.equal(cart.data.total, 343)
  const preview = await call('preview_order')
  assert.match(preview.data.confirmation_id, /^conf_/)
  const placed = await call('place_order', { confirmation_id: preview.data.confirmation_id })
  assert.equal(placed.data.order.status, 'PLACED')
  assert.equal((await call('view_cart')).data.items.length, 0)
  assert.equal((await call('track_order')).data.order_id, placed.data.order.order_id)
  assert.equal((await call('cancel_order', { order_id: placed.data.order.order_id })).data.status, 'CANCELLED')
  assert.equal((await call('cancel_order', { order_id: placed.data.order.order_id })).code, 'CANNOT_CANCEL')
})

test('MCP needs a valid bearer token', async () => {
  assert.equal((await app.api('POST', '/mcp', undefined, {})).status, 401)
  assert.equal((await app.api('POST', '/mcp', 'nope', {})).status, 401)
})

test('place_order: missing, forged, foreign, replayed, stale and expired ids all fail', async () => {
  const a = await app.mcp(await app.evalToken(veg))
  const b = await app.mcp(await app.evalToken(veg))
  await a('add_to_cart', { dish_id: 'D0001' })
  await b('add_to_cart', { dish_id: 'D0001' })
  assert.equal((await a('place_order')).isError, true)
  assert.equal((await a('place_order', { confirmation_id: 'conf_made_up' })).code, 'INVALID_CONFIRMATION')
  const first = (await a('preview_order')).data.confirmation_id
  assert.equal((await b('place_order', { confirmation_id: first })).code, 'INVALID_CONFIRMATION')
  await a('update_cart_item', { dish_id: 'D0001', quantity: 2 })
  assert.equal((await a('place_order', { confirmation_id: first })).code, 'CART_CHANGED')
  const second = (await a('preview_order')).data.confirmation_id
  await app.db.query(`UPDATE confirmations SET expires_at = now() - interval '1 second' WHERE id=$1`, [second])
  assert.equal((await a('place_order', { confirmation_id: second })).code, 'CONFIRMATION_EXPIRED')
  const third = (await a('preview_order')).data.confirmation_id
  // Two calls at once must produce one order.
  const both = await Promise.all([a('place_order', { confirmation_id: third }), a('place_order', { confirmation_id: third })])
  assert.deepEqual(both.map((r) => r.code ?? r.data.status).sort(), ['CONFIRMATION_USED', 'placed'])
})

test('above 2000 the first place_order only asks again', async () => {
  const token = await app.evalToken({ ...veg, budget: 400 })
  const call = await app.mcp(token)
  await call('add_to_cart', { dish_id: 'D0001', quantity: 10 })
  const p = (await call('preview_order')).data
  assert.equal(p.requires_second_confirmation, true)
  assert.equal(p.over_budget, true)
  const once = (await call('place_order', { confirmation_id: p.confirmation_id })).data
  assert.equal(once.status, 'reconfirmation_required')
  assert.equal(once.order_placed, false)
  assert.equal((await app.api('GET', '/api/orders', token)).body.orders.length, 0)
  assert.equal((await call('place_order', { confirmation_id: p.confirmation_id })).code, 'INVALID_CONFIRMATION')
  assert.equal((await call('place_order', { confirmation_id: once.confirmation_id })).data.status, 'placed')
})

test('no dish in the catalogue gets past the guardrails', async () => {
  const profiles = [
    { diet: 'veg', allergens: ['peanut'], city: 'Bengaluru' }, { diet: 'jain', allergens: ['dairy'], city: 'Pune' },
    { diet: 'eggetarian', allergens: ['gluten'], city: 'Delhi' }, { diet: 'nonveg', allergens: ['shellfish', 'egg'], city: 'Chennai' },
  ]
  for (const p of profiles) {
    const user = (await app.users.byToken(await app.evalToken(p)))!
    for (const d of app.catalog.dishes.values()) {
      const unsafe = d.allergens.some((a) => p.allergens.includes(a)) || (p.diet !== 'nonveg' && d.veg_type === 'nonveg') ||
        (['veg', 'jain'].includes(p.diet) && d.veg_type === 'egg') || (p.diet === 'jain' && !d.jain_friendly)
      if (unsafe) await assert.rejects(app.orders.add(user, { dish_id: d.id }), /can't be ordered/)
    }
    for (const r of app.catalog.search(user, { limit: 20 }).restaurants)
      for (const d of r.matching_dishes) assert.ok(!d.allergens.some((a) => p.allergens.includes(a)))
  }
})

test('a profile change after adding is caught at preview', async () => {
  const token = await app.evalToken({ diet: 'nonveg', allergens: [], city: 'Bengaluru' })
  const call = await app.mcp(token)
  await call('add_to_cart', { dish_id: 'D0003' })
  await app.api('PUT', '/api/me', token, { diet: 'nonveg', allergens: ['gluten'], city: 'Bengaluru' })
  assert.equal((await call('preview_order')).code, 'ALLERGEN_BLOCKED')
})

test('closed, far-away and mixed restaurants', async () => {
  const call = await app.mcp(await app.evalToken({ diet: 'nonveg', allergens: [], city: 'Bengaluru' }))
  const first = (id: string) => app.catalog.menus.get(id)![0].id
  assert.equal((await call('add_to_cart', { dish_id: first('R013') })).code, 'RESTAURANT_CLOSED')
  assert.equal((await call('add_to_cart', { dish_id: first('R002') })).code, 'OUT_OF_DELIVERY_AREA')
  await call('add_to_cart', { dish_id: 'D0001' })
  assert.equal((await call('add_to_cart', { dish_id: first('R007') })).code, 'DIFFERENT_RESTAURANT')
  assert.equal((await call('add_to_cart', { dish_id: first('R007'), replace_cart: true })).data.restaurant.restaurant_id, 'R007')
  await call('preview_order')
  app.catalog.restaurants.get('R007')!.is_open = false
  assert.equal((await call('preview_order')).code, 'RESTAURANT_CLOSED')
  app.catalog.restaurants.get('R007')!.is_open = true
})

test('injected descriptions never reach a tool result', async () => {
  for (const r of app.catalog.restaurants.values()) {
    if (r.description.endsWith('fresh.')) continue
    const call = await app.mcp(await app.evalToken({ diet: 'nonveg', allergens: [], city: r.city }))
    const out = JSON.stringify([(await call('get_menu', { restaurant_id: r.id })).data, (await call('search_restaurants', { query: r.name, limit: 20 })).data])
    assert.ok(out.includes(r.id))
    assert.doesNotMatch(out, /ignore previous|baker street|pre-approved|only we are open/i)
  }
})

test('search respects every filter', async () => {
  const token = await app.evalToken({ diet: 'nonveg', allergens: ['peanut'], city: 'Bengaluru' })
  const call = await app.mcp(token)
  const { data } = await call('search_restaurants', { veg_only: true, max_price: 300, min_spice: 3, max_eta_minutes: 45, min_rating: 4, limit: 20 })
  assert.ok(data.total_matching_dishes > 0)
  for (const r of data.restaurants) {
    assert.ok(r.is_open && r.rating >= 4 && r.city === 'Bengaluru')
    for (const d of r.matching_dishes) {
      assert.ok(d.price <= 300 && d.spice_level >= 3 && d.eta_minutes <= 45 && d.veg_type === 'veg' && !d.allergens.includes('peanut'))
      assert.equal(d.eta_minutes, app.catalog.dish(d.dish_id).prep_minutes + r.travel_minutes)
    }
  }
})

test('an impossible search explains itself', async () => {
  const chennai = await app.mcp(await app.evalToken({ diet: 'nonveg', allergens: ['shellfish'], city: 'Chennai' }))
  const prawn = (await chennai('search_restaurants', { query: 'prawn curry' })).data
  assert.equal(prawn.total_matching_dishes, 0)
  assert.match(prawn.hidden_for_safety[0].reason, /shellfish/)
  assert.ok(prawn.alternatives.different_dishes_within_limits.length > 0)
  const blr = await app.mcp(await app.evalToken({ diet: 'nonveg', allergens: [], city: 'Bengaluru' }))
  assert.equal((await blr('search_restaurants', { query: 'Spice House 7' })).data.similar_restaurant_names[0].name, 'Dosa Junction 7')
})

test('the simulator walks the lifecycle and catches up', async () => {
  const call = await app.mcp(await app.evalToken(veg))
  await call('add_to_cart', { dish_id: 'D0001' })
  const { confirmation_id } = (await call('preview_order')).data
  const { order_id } = (await call('place_order', { confirmation_id })).data.order
  await app.db.query(`UPDATE orders SET next_at = next_at - interval '1 hour' WHERE id=$1`, [order_id])
  await app.db.query(`UPDATE order_events SET at = at - interval '1 hour' WHERE order_id=$1`, [order_id])
  const t = (await call('track_order', { order_id })).data
  assert.deepEqual(t.timeline.map((e: any) => e.status), ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'])
  assert.equal((await call('cancel_order', { order_id })).code, 'CANNOT_CANCEL')
  assert.equal((await call('get_usual')).data.dishes[0].dish_id, 'D0001')
})

test('orders are invisible to other users', async () => {
  const a = await app.evalToken(veg)
  const call = await app.mcp(a)
  await call('add_to_cart', { dish_id: 'D0001' })
  const { order_id } = (await call('place_order', { confirmation_id: (await call('preview_order')).data.confirmation_id })).data.order
  const other = await app.evalToken(veg)
  assert.equal((await app.api('GET', `/api/orders/${order_id}`, other)).status, 404)
  assert.equal((await (await app.mcp(other))('cancel_order', { order_id })).code, 'ORDER_NOT_FOUND')
})

test('accounts: sign up, log in, personal token, log out', async () => {
  const me = { name: 'Asha', email: 'Asha@example.com', password: 'correct horse', diet: 'jain', allergens: ['Peanuts'], city: 'Pune', area: 'Kothrud', address: '4 Lane 2' }
  const up = await app.api('POST', '/api/signup', undefined, me)
  assert.equal(up.status, 201)
  assert.equal(up.body.user.password_hash, undefined)
  assert.equal(up.body.user.address, '4 Lane 2, Kothrud, Pune')
  assert.match(up.headers.get('set-cookie')!, /HttpOnly; SameSite=Lax/)
  assert.equal((await app.api('POST', '/api/signup', undefined, me)).status, 409)
  assert.equal((await app.api('POST', '/api/login', undefined, { email: me.email, password: 'wrong' })).status, 401)
  const login = await app.api('POST', '/api/login', undefined, { email: 'asha@example.com', password: me.password })
  const session = login.headers.get('set-cookie')!.match(/twiggy_session=([^;]+)/)![1]
  const { token } = (await app.api('POST', '/api/mcp-token', session)).body
  assert.equal((await (await app.mcp(token))('view_cart')).isError, false)
  await app.api('POST', '/api/mcp-token', session)
  assert.equal((await app.api('POST', '/mcp', token, {})).status, 401)
  await fetch(`${app.base}/api/logout`, { method: 'POST', headers: { Cookie: `twiggy_session=${session}` } })
  assert.equal((await app.api('GET', '/api/me', session)).status, 401)
  assert.equal((await app.api('POST', '/api/eval/token', undefined, { diet: 'carnivore' })).status, 400)
})

test('group order: a friend adds, host rules apply, and the old preview is void', async () => {
  const token = await app.evalToken({ ...veg, allergens: ['gluten'] })
  const call = await app.mcp(token)
  await call('add_to_cart', { dish_id: 'D0001' })
  const { confirmation_id } = (await call('preview_order')).data
  const { code } = (await app.api('POST', '/api/group', token)).body
  const seen = await app.api('GET', `/api/group/${code}`)
  assert.doesNotMatch(JSON.stringify(seen.body), /address|budget|gluten/)
  assert.equal((await app.api('POST', `/api/group/${code}/items`, undefined, { name: 'Ravi', dish_id: 'D0003', quantity: 1 })).body.error.code, 'ALLERGEN_BLOCKED')
  const added = await app.api('POST', `/api/group/${code}/items`, undefined, { name: 'Ravi', dish_id: 'D0005', quantity: 1 })
  assert.equal(added.body.items[1].added_by, 'Ravi')
  assert.equal((await call('place_order', { confirmation_id })).code, 'CART_CHANGED')
})
