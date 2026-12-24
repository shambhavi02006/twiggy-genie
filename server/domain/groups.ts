import type { Db } from '../db.ts'
import type { Catalog } from './catalog.ts'
import { DomainError } from './errors.ts'
import { safeName } from './guardrails.ts'
import type { Orders } from './orders.ts'
import { newId, type User } from './users.ts'

/**
 * Group orders: friends add dishes to the host's cart from a link. The host's diet and allergen
 * rules cover the whole cart, only the host can order, and any late addition changes the cart
 * fingerprint, so the host must preview and confirm again.
 */
export class Groups {
  db: Db
  catalog: Catalog
  orders: Orders
  constructor(db: Db, catalog: Catalog, orders: Orders) {
    this.db = db
    this.catalog = catalog
    this.orders = orders
  }

  async create(user: User) {
    const cart = await this.orders.cart(user)
    if (!cart.restaurant) throw new DomainError('CART_EMPTY', 'Add a dish first so your friends know which restaurant you are ordering from.')
    const code = newId('g', 9)
    await this.db.query('DELETE FROM group_links WHERE user_id=$1', [user.id])
    await this.db.query('INSERT INTO group_links (code, user_id, expires_at) VALUES ($1,$2,$3)', [code, user.id, new Date(Date.now() + 3 * 3_600_000)])
    return { code }
  }

  private async host(code: string): Promise<User> {
    const [host] = await this.db.query<User>(
      `SELECT u.id, u.email, u.name, u.diet, u.allergens, u.budget, u.city, u.address, u.lat, u.lng
       FROM group_links g JOIN users u ON u.id = g.user_id WHERE g.code=$1 AND g.expires_at > now()`, [code])
    if (!host) throw new DomainError('GROUP_NOT_FOUND', 'This group order link has expired.', undefined, 404)
    return host
  }

  async view(code: string) {
    const host = await this.host(code)
    const cart = await this.orders.cart(host)
    const menu = cart.restaurant && this.catalog.menu(host, cart.restaurant.restaurant_id, true)
    // Friends see the food, not the host's address, budget or allergies.
    return {
      host: safeName(host.name.split(' ')[0]), restaurant: menu && { name: menu.restaurant.name, about: menu.restaurant.about },
      menu: menu?.dishes.map(({ dish_id, name, price, veg_type, spice_level, allergens }) => ({ dish_id, name, price, veg_type, spice_level, allergens })) ?? [],
      items: cart.items.map((i) => ({ name: i.name, quantity: i.quantity, line_total: i.line_total, added_by: i.added_by })), total: cart.total,
    }
  }

  async add(code: string, input: { name: string; dish_id: string; quantity: number }) {
    const host = await this.host(code)
    const cart = await this.orders.cart(host)
    if (cart.restaurant?.restaurant_id !== this.catalog.dish(input.dish_id).restaurant_id)
      throw new DomainError('DIFFERENT_RESTAURANT', 'The host has changed the restaurant. Refresh to see the new menu.')
    await this.orders.add(host, { dish_id: input.dish_id, quantity: input.quantity, added_by: safeName(input.name).slice(0, 30) || 'Friend' })
    return this.view(code)
  }
}
