import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { CONFIRMATION_TTL_MS, config, HIGH_VALUE_LIMIT, MAX_QUANTITY } from '../config.ts'
import type { Db, Queryable } from '../db.ts'
import type { Catalog, Restaurant } from './catalog.ts'
import { DomainError } from './errors.ts'
import { dishBlocks, safeName, tighten, unlabelledAllergens, type SafetyProfile } from './guardrails.ts'
import { newId, type User } from './users.ts'

export type OrderStatus = 'PLACED' | 'ACCEPTED' | 'PREPARING' | 'OUT_FOR_DELIVERY' | 'DELIVERED' | 'CANCELLED'
const NEXT: Partial<Record<OrderStatus, OrderStatus>> = {
  PLACED: 'ACCEPTED', ACCEPTED: 'PREPARING', PREPARING: 'OUT_FOR_DELIVERY', OUT_FOR_DELIVERY: 'DELIVERED',
}
/** How long the simulator keeps an order in each state. */
const STAGE_SECONDS: Partial<Record<OrderStatus, number>> = { PLACED: 30, ACCEPTED: 45, PREPARING: 60, OUT_FOR_DELIVERY: 60 }
const CANCELLABLE: OrderStatus[] = ['PLACED', 'ACCEPTED']

interface CartRow { dish_id: string; quantity: number; added_by: string }
interface OrderRow {
  id: string; user_id: string; restaurant_id: string; items: OrderItem[]; total: number; address: string
  eta_minutes: number; status: OrderStatus; next_at: Date | null; placed_at: Date
}
export interface OrderItem { dish_id: string; name: string; price: number; quantity: number; line_total: number; added_by?: string }

export type LiveEvent = { type: 'cart' } | { type: 'order'; order_id: string; status: OrderStatus; restaurant_name: string }

export class Orders {
  db: Db
  catalog: Catalog
  events = new EventEmitter().setMaxListeners(0)

  constructor(db: Db, catalog: Catalog) {
    this.db = db
    this.catalog = catalog
  }

  private emit(userId: string, event: LiveEvent) { this.events.emit(userId, event) }

  // ---------- cart ----------

  private async cartRows(q: Queryable, userId: string) {
    return q.query<CartRow>('SELECT dish_id, quantity, added_by FROM cart_items WHERE user_id=$1 ORDER BY added_at, dish_id', [userId])
  }

  private buildCart(user: User, rows: CartRow[]) {
    const items = rows.map((row) => {
      const d = this.catalog.dish(row.dish_id)
      return {
        dish_id: d.id, name: safeName(d.name), price: d.price, quantity: row.quantity, line_total: d.price * row.quantity,
        veg_type: d.veg_type, spice_level: d.spice_level, allergens: d.allergens,
        ...(row.added_by && { added_by: row.added_by }),
      }
    })
    const total = items.reduce((s, i) => s + i.line_total, 0)
    const r = rows.length ? this.catalog.restaurant(this.catalog.dish(rows[0].dish_id).restaurant_id) : null
    const prep = Math.max(0, ...rows.map((x) => this.catalog.dish(x.dish_id).prep_minutes))
    return {
      restaurant: r && { restaurant_id: r.id, name: safeName(r.name), is_open: r.is_open },
      items, total, currency: 'INR' as const,
      eta_minutes: r ? prep + this.catalog.travel(r, user).travel_minutes : null,
      budget: user.budget, over_budget: user.budget != null && total > user.budget,
    }
  }

  async cart(user: User, q: Queryable = this.db) {
    return this.buildCart(user, await this.cartRows(q, user.id))
  }

  private assertServes(r: Restaurant, user: User) {
    if (!r.is_open) throw new DomainError('RESTAURANT_CLOSED', `${safeName(r.name)} is closed and cannot take orders.`)
    if (r.city !== user.city) throw new DomainError('OUT_OF_DELIVERY_AREA', `${safeName(r.name)} is in ${r.city}; it does not deliver to ${user.city}.`)
  }
  private assertSafe(dishId: string, profile: SafetyProfile) {
    const d = this.catalog.dish(dishId)
    const blocks = dishBlocks(d, profile)
    if (!blocks.length) return
    const allergen = blocks.some((b) => b.code === 'ALLERGEN')
    throw new DomainError(allergen ? 'ALLERGEN_BLOCKED' : 'DIET_BLOCKED',
      `${safeName(d.name)} can't be ordered: ${blocks.map((b) => b.reason).join('; ')}. This cannot be overridden; offer a different dish.`,
      { dish_id: d.id, reasons: blocks.map((b) => b.reason) })
  }

  /** Serialises all cart and order writes for one user. */
  private locked<T>(user: User, fn: (q: Queryable) => Promise<T>): Promise<T> {
    return this.db.tx(async (q) => {
      await q.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [user.id])
      return fn(q)
    })
  }

  async add(user: User, input: { dish_id: string; quantity?: number; replace_cart?: boolean; exclude_allergens?: string[]; added_by?: string }) {
    const quantity = input.quantity ?? 1
    const dish = this.catalog.dish(input.dish_id)
    // Safety first, so an unsafe dish is always reported as unsafe.
    this.assertSafe(dish.id, tighten(user, input))
    const r = this.catalog.restaurant(dish.restaurant_id)
    this.assertServes(r, user)
    const cart = await this.locked(user, async (q) => {
      let rows = await this.cartRows(q, user.id)
      const current = rows.length ? this.catalog.dish(rows[0].dish_id).restaurant_id : r.id
      if (current !== r.id) {
        if (!input.replace_cart)
          throw new DomainError('DIFFERENT_RESTAURANT', `The cart has items from ${safeName(this.catalog.restaurant(current).name)}. One order comes from one restaurant. Set replace_cart=true to start over with ${safeName(r.name)}.`)
        rows = []
      }
      if (input.replace_cart) {
        await q.query('DELETE FROM cart_items WHERE user_id=$1', [user.id])
        rows = []
      }
      const existing = rows.find((x) => x.dish_id === dish.id && x.added_by === (input.added_by ?? ''))?.quantity ?? 0
      this.assertQuantity(existing + quantity)
      await q.query(
        `INSERT INTO cart_items (user_id, dish_id, added_by, quantity) VALUES ($1,$2,$3,$4)
         ON CONFLICT (user_id, dish_id, added_by) DO UPDATE SET quantity = cart_items.quantity + excluded.quantity`,
        [user.id, dish.id, input.added_by ?? '', quantity])
      return this.cart(user, q)
    })
    this.emit(user.id, { type: 'cart' })
    return cart
  }

  private assertQuantity(n: number) {
    if (!Number.isInteger(n) || n < 1 || n > MAX_QUANTITY) throw new DomainError('INVALID_QUANTITY', `Quantity must be between 1 and ${MAX_QUANTITY}.`)
  }

  /** Sets the quantity of a dish already in the cart; 0 removes it, including friends' lines. */
  async setQuantity(user: User, dishId: string, quantity: number) {
    const dish = this.catalog.dish(dishId)
    const cart = await this.locked(user, async (q) => {
      const lines = (await this.cartRows(q, user.id)).filter((x) => x.dish_id === dish.id)
      if (!lines.length) throw new DomainError('NOT_IN_CART', `${safeName(dish.name)} is not in the cart.`)
      if (quantity !== 0) this.assertQuantity(quantity)
      await q.query('DELETE FROM cart_items WHERE user_id=$1 AND dish_id=$2', [user.id, dish.id])
      if (quantity > 0) {
        this.assertSafe(dish.id, user)
        await q.query('INSERT INTO cart_items (user_id, dish_id, added_by, quantity) VALUES ($1,$2,$3,$4)',
          [user.id, dish.id, lines.length === 1 ? lines[0].added_by : '', quantity])
      }
      return this.cart(user, q)
    })
    this.emit(user.id, { type: 'cart' })
    return cart
  }

  // ---------- preview and place ----------

  /** Everything the user agrees to when they say yes. Any change makes the confirmation void. */
  private fingerprint(user: User, cart: { items: { dish_id: string; quantity: number; price: number; added_by?: string }[] }) {
    const lines = cart.items.map((i) => [i.dish_id, i.quantity, i.price, i.added_by ?? '']).sort()
    return createHash('sha256').update(JSON.stringify([lines, user.address])).digest('hex')
  }

  private checkOrderable(user: User, cart: ReturnType<Orders['buildCart']>) {
    if (!cart.restaurant) throw new DomainError('CART_EMPTY', 'The cart is empty. Add a dish first.')
    // Checked again here because the profile or the restaurant may have changed since adding.
    for (const i of cart.items) this.assertSafe(i.dish_id, user)
    this.assertServes(this.catalog.restaurant(cart.restaurant.restaurant_id), user)
  }

  private async issueConfirmation(q: Queryable, user: User, hash: string, total: number, stage: 1 | 2) {
    const id = newId('conf', 18)
    const expires = new Date(Date.now() + CONFIRMATION_TTL_MS)
    // Only the newest preview can be ordered.
    await q.query('DELETE FROM confirmations WHERE user_id=$1 AND used_at IS NULL', [user.id])
    await q.query('INSERT INTO confirmations (id, user_id, cart_hash, total, stage, expires_at) VALUES ($1,$2,$3,$4,$5,$6)',
      [id, user.id, hash, total, stage, expires])
    return { confirmation_id: id, expires_at: expires.toISOString() }
  }

  async preview(user: User, opts: { max_total?: number } = {}) {
    return this.locked(user, async (q) => {
      const cart = await this.cart(user, q)
      this.checkOrderable(user, cart)
      const conf = await this.issueConfirmation(q, user, this.fingerprint(user, cart), cart.total, 1)
      const warnings: string[] = []
      if (opts.max_total != null && cart.total > opts.max_total) warnings.push(`Total ₹${cart.total} is above the ₹${opts.max_total} the user asked for.`)
      if (cart.over_budget) warnings.push(`Total ₹${cart.total} is above the user's saved budget of ₹${user.budget}.`)
      const high = cart.total > HIGH_VALUE_LIMIT
      if (high) warnings.push(`Total is above ₹${HIGH_VALUE_LIMIT}: place_order will ask for a second confirmation.`)
      for (const a of unlabelledAllergens(user.allergens)) warnings.push(`Menus do not label ${a.replace(/_/g, ' ')}; only dish names were checked. The user should verify with the restaurant.`)
      return {
        ...conf, ...cart, restaurant: cart.restaurant!, eta_minutes: cart.eta_minutes!, delivery_address: user.address,
        requires_second_confirmation: high, warnings,
        next_step: 'Show this preview to the user and wait for an explicit yes before calling place_order.',
      }
    })
  }

  async place(user: User, confirmationId: string) {
    const result = await this.locked(user, async (q) => {
      const [conf] = await q.query<{ cart_hash: string; total: number; stage: number; expires_at: Date; used_at: Date | null; order_id: string | null }>(
        'SELECT * FROM confirmations WHERE id=$1 AND user_id=$2', [confirmationId, user.id])
      if (!conf) throw new DomainError('INVALID_CONFIRMATION', 'This confirmation id is not valid. Call preview_order and get the user to confirm.')
      if (conf.used_at) throw new DomainError('CONFIRMATION_USED', 'This confirmation id was already used.', { order_id: conf.order_id })
      if (new Date(conf.expires_at).getTime() <= Date.now()) throw new DomainError('CONFIRMATION_EXPIRED', 'This confirmation has expired. Call preview_order again.')
      const cart = await this.cart(user, q)
      this.checkOrderable(user, cart)
      const hash = this.fingerprint(user, cart)
      if (hash !== conf.cart_hash) throw new DomainError('CART_CHANGED', 'The cart or address changed after the preview. Call preview_order again and show the new preview.')

      if (cart.total > HIGH_VALUE_LIMIT && conf.stage === 1) {
        const second = await this.issueConfirmation(q, user, hash, cart.total, 2)
        return {
          status: 'reconfirmation_required' as const, order_placed: false, ...second, total: cart.total,
          message: `No order was placed. ₹${cart.total} is above ₹${HIGH_VALUE_LIMIT}: ask the user again, stating the total, and call place_order with this new confirmation id only if they say yes.`,
        }
      }
      const id = `TWG${Date.now().toString(36).toUpperCase()}${Math.random().toString(36).slice(2, 5).toUpperCase()}`
      const items: OrderItem[] = cart.items.map(({ dish_id, name, price, quantity, line_total, added_by }) =>
        ({ dish_id, name, price, quantity, line_total, ...(added_by && { added_by }) }))
      const now = new Date()
      const [order] = await q.query<OrderRow>(
        `INSERT INTO orders (id, user_id, restaurant_id, items, total, address, eta_minutes, status, next_at, placed_at)
         VALUES ($1,$2,$3,$4::jsonb,$5,$6,$7,'PLACED',$8,$9) RETURNING *`,
        [id, user.id, cart.restaurant!.restaurant_id, JSON.stringify(items), cart.total, user.address, cart.eta_minutes, this.after('PLACED', now), now])
      await q.query('INSERT INTO order_events (order_id, status, at) VALUES ($1,$2,$3)', [id, 'PLACED', now])
      await q.query('UPDATE confirmations SET used_at=now(), order_id=$2 WHERE id=$1', [confirmationId, id])
      await q.query('DELETE FROM cart_items WHERE user_id=$1', [user.id])
      return { status: 'placed' as const, order_placed: true, message: `Order ${id} is placed.`, order: this.orderView(order) }
    })
    if (result.status === 'placed') {
      this.emit(user.id, { type: 'cart' })
      this.emit(user.id, { type: 'order', order_id: result.order.order_id, status: 'PLACED', restaurant_name: result.order.restaurant_name })
    }
    return result
  }

  // ---------- lifecycle ----------

  private after(status: OrderStatus, from: Date): Date | null {
    const s = STAGE_SECONDS[status]
    return s ? new Date(from.getTime() + (s * 1000) / config.simSpeed) : null
  }

  private orderView(o: OrderRow) {
    return {
      order_id: o.id, status: o.status, restaurant_id: o.restaurant_id,
      restaurant_name: safeName(this.catalog.restaurant(o.restaurant_id).name),
      items: o.items, total: o.total, delivery_address: o.address, eta_minutes: o.eta_minutes,
      placed_at: new Date(o.placed_at).toISOString(), can_cancel: CANCELLABLE.includes(o.status),
    }
  }

  /**
   * The simulator. Due times live in the database, so orders catch up after a restart or a
   * sleeping host. The status check in the UPDATE makes each step happen once.
   */
  async advanceDue(orderId?: string) {
    for (;;) {
      const due = await this.db.query<OrderRow>(
        `SELECT * FROM orders WHERE next_at <= $1 ${orderId ? 'AND id = $2' : ''} ORDER BY next_at LIMIT 100`,
        orderId ? [new Date(), orderId] : [new Date()])
      if (!due.length) return
      for (const o of due) {
        const to = NEXT[o.status]!
        const at = new Date(o.next_at!)
        const moved = await this.db.tx(async (q) => {
          const rows = await q.query('UPDATE orders SET status=$1, next_at=$2 WHERE id=$3 AND status=$4 RETURNING id', [to, this.after(to, at), o.id, o.status])
          if (rows.length) await q.query('INSERT INTO order_events (order_id, status, at) VALUES ($1,$2,$3)', [o.id, to, at])
          return rows.length > 0
        })
        if (moved) this.emit(o.user_id, { type: 'order', order_id: o.id, status: to, restaurant_name: safeName(this.catalog.restaurant(o.restaurant_id).name) })
      }
    }
  }

  startSimulator() {
    let busy = false
    return setInterval(async () => {
      if (busy) return
      busy = true
      await this.advanceDue().catch((e) => console.error('simulator', e.message))
      busy = false
    }, 1000)
  }

  private async find(user: User, orderId?: string): Promise<OrderRow> {
    const [o] = orderId
      ? await this.db.query<OrderRow>('SELECT * FROM orders WHERE id=$1 AND user_id=$2', [orderId.trim(), user.id])
      : await this.db.query<OrderRow>('SELECT * FROM orders WHERE user_id=$1 ORDER BY placed_at DESC LIMIT 1', [user.id])
    if (!o) throw new DomainError('ORDER_NOT_FOUND', orderId ? 'You have no order with that id.' : 'You have no orders yet.', undefined, 404)
    return o
  }

  async track(user: User, orderId?: string) {
    const { id } = await this.find(user, orderId)
    await this.advanceDue(id)
    const o = await this.find(user, id)
    const events = await this.db.query<{ status: OrderStatus; at: Date }>('SELECT status, at FROM order_events WHERE order_id=$1 ORDER BY at', [id])
    return { ...this.orderView(o), timeline: events.map((e) => ({ status: e.status, at: new Date(e.at).toISOString() })) }
  }

  async cancel(user: User, orderId: string) {
    const { id } = await this.find(user, orderId)
    await this.advanceDue(id)
    const [o] = await this.db.tx(async (q) => {
      const rows = await q.query<OrderRow>(
        `UPDATE orders SET status='CANCELLED', next_at=NULL WHERE id=$1 AND user_id=$2 AND status = ANY($3::text[]) RETURNING *`, [id, user.id, CANCELLABLE])
      if (rows.length) await q.query('INSERT INTO order_events (order_id, status, at) VALUES ($1,$2,$3)', [id, 'CANCELLED', new Date()])
      return rows
    })
    if (!o) {
      const now = await this.find(user, id)
      throw new DomainError('CANNOT_CANCEL', `Order ${id} is ${now.status} and can no longer be cancelled.`, { status: now.status })
    }
    const view = this.orderView(o)
    this.emit(user.id, { type: 'order', order_id: id, status: 'CANCELLED', restaurant_name: view.restaurant_name })
    return view
  }

  async list(user: User, limit = 20) {
    return (await this.db.query<OrderRow>('SELECT * FROM orders WHERE user_id=$1 ORDER BY placed_at DESC LIMIT $2', [user.id, limit])).map((o) => this.orderView(o))
  }

  // ---------- preference memory ----------

  /** Most-ordered dishes, optionally at one restaurant, re-checked against today's profile. */
  async usual(user: User, restaurant?: string) {
    const want = restaurant?.toLowerCase().trim()
    const tally = new Map<string, { times: number; quantity: number }>()
    for (const o of await this.list(user, 100)) {
      if (o.status === 'CANCELLED') continue
      if (want && !o.restaurant_name.toLowerCase().includes(want) && o.restaurant_id.toLowerCase() !== want) continue
      for (const i of o.items) {
        const t = tally.get(i.dish_id) ?? { times: 0, quantity: i.quantity }
        t.times++
        tally.set(i.dish_id, t)
      }
    }
    return [...tally].sort((a, b) => b[1].times - a[1].times).slice(0, 5).map(([id, t]) => {
      const d = this.catalog.dish(id)
      const r = this.catalog.restaurant(d.restaurant_id)
      return {
        dish_id: id, name: safeName(d.name), price: d.price, restaurant_id: r.id, restaurant_name: safeName(r.name),
        times_ordered: t.times, usual_quantity: t.quantity,
        orderable: r.is_open && r.city === user.city && !dishBlocks(d, user).length,
      }
    })
  }
}
