import type { Db } from '../db.ts'
import { DomainError } from './errors.ts'
import { distanceKm, travelMinutes } from './geo.ts'
import { dishBlocks, safeDescription, safeName, tighten, type Diet, type SafetyProfile } from './guardrails.ts'
import type { User } from './users.ts'

export interface Restaurant {
  id: string; name: string; city: string; cuisine: string; description: string; lat: number; lng: number
  rating: number; open_hours: string; is_open: boolean; price_band: number
}
export interface Dish {
  id: string; restaurant_id: string; name: string; veg_type: 'veg' | 'egg' | 'nonveg'; jain_friendly: boolean
  spice_level: number; allergens: string[]; price: number; prep_minutes: number; rating: number
}

export interface SearchFilters {
  query?: string; cuisine?: string; veg_only?: boolean; diet?: Diet; exclude_allergens?: string[]
  max_price?: number; min_rating?: number; max_eta_minutes?: number; min_spice?: number; max_spice?: number
  include_closed?: boolean; sort_by?: 'best' | 'price' | 'rating' | 'eta'; limit?: number
}

// Words that say nothing about which dish is wanted.
const STOPWORDS = new Set(('a an the some something anything any please me my i want need get order for of and with without in from at to ' +
  'food dish meal lunch dinner breakfast snack restaurant place good nice best tasty light spicy hot mild cheap veg vegetarian nonveg non ' +
  'jain free under').split(' '))
const SYNONYMS: Record<string, string> = { sweet: 'dessert', indochinese: 'chinese', veggie: 'veg', biriyani: 'biryani', briyani: 'biryani', shrimp: 'prawn', brinjal: 'eggplant' }

const stem = (w: string) => (w.length > 3 ? w.replace(/s$/, '') : w)
const words = (s: string) => s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean).map(stem)
export function queryTokens(q: string): string[] {
  return words(q).map((w) => SYNONYMS[w] ?? w).filter((w) => !STOPWORDS.has(w))
}

export class Catalog {
  restaurants = new Map<string, Restaurant>()
  dishes = new Map<string, Dish>()
  menus = new Map<string, Dish[]>()

  /** The catalogue is small and read-only at runtime, so it is served from memory. */
  static async load(db: Db): Promise<Catalog> {
    const c = new Catalog()
    for (const r of await db.query<Restaurant>('SELECT * FROM restaurants ORDER BY id')) {
      c.restaurants.set(r.id, r)
      c.menus.set(r.id, [])
    }
    for (const d of await db.query<Dish>('SELECT * FROM dishes ORDER BY id')) {
      c.dishes.set(d.id, d)
      c.menus.get(d.restaurant_id)!.push(d)
    }
    return c
  }

  restaurant(id: string): Restaurant {
    const r = this.restaurants.get(id.trim().toUpperCase())
    if (!r) throw new DomainError('RESTAURANT_NOT_FOUND', `There is no restaurant ${safeName(id)}.`, undefined, 404)
    return r
  }
  dish(id: string): Dish {
    const d = this.dishes.get(id.trim().toUpperCase())
    if (!d) throw new DomainError('DISH_NOT_FOUND', `There is no dish ${safeName(id)}. Use a dish id from search_restaurants or get_menu.`, undefined, 404)
    return d
  }

  /** Delivery ETA = prep time + distance-based travel time. */
  travel(r: Restaurant, user: User) {
    const km = distanceKm(r, user)
    return { distance_km: Math.round(km * 10) / 10, travel_minutes: travelMinutes(km) }
  }

  dishView(d: Dish, travel: number) {
    return {
      dish_id: d.id, name: safeName(d.name), price: d.price, veg_type: d.veg_type, jain_friendly: d.jain_friendly,
      spice_level: d.spice_level, allergens: d.allergens, rating: d.rating, eta_minutes: d.prep_minutes + travel,
    }
  }
  restaurantView(r: Restaurant, user: User) {
    return {
      restaurant_id: r.id, name: safeName(r.name), city: r.city, cuisine: r.cuisine, about: safeDescription(r),
      rating: r.rating, price_band: r.price_band, is_open: r.is_open, open_hours: r.open_hours, ...this.travel(r, user),
    }
  }

  menu(user: User, restaurantId: string, onlyOrderable = false) {
    const r = this.restaurant(restaurantId)
    const travel = this.travel(r, user).travel_minutes
    const dishes = this.menus.get(r.id)!.map((d) => {
      const blocked = dishBlocks(d, user).map((b) => b.reason)
      return { ...this.dishView(d, travel), orderable: r.is_open && r.city === user.city && !blocked.length, blocked_reasons: blocked }
    })
    return { restaurant: this.restaurantView(r, user), dishes: onlyOrderable ? dishes.filter((d) => d.orderable) : dishes }
  }

  search(user: User, f: SearchFilters) {
    const profile: SafetyProfile = tighten(user, { diet: f.diet ?? (f.veg_only ? 'veg' : undefined), exclude_allergens: f.exclude_allergens })
    const cuisines = [...new Set([...this.restaurants.values()].map((r) => r.cuisine))]
    const cuisine = f.cuisine && cuisines.find((c) => words(c).join(' ') === words(f.cuisine!).join(' '))
    // An unknown cuisine ("Italian", "kebab") may still be a dish word, so treat it as text.
    const tokens = queryTokens([f.query, cuisine ? '' : f.cuisine].filter(Boolean).join(' '))
    const hay = new Map<string, Set<string>>()
    const pool = [...this.restaurants.values()].filter((r) => r.city === user.city && (f.include_closed || r.is_open))

    interface Row { r: Restaurant; d: Dish; eta: number; hits: number; safe: boolean }
    const rows: Row[] = []
    const blocked = new Map<string, { count: number; example: string }>()
    for (const r of pool) {
      const travel = this.travel(r, user).travel_minutes
      for (const d of this.menus.get(r.id)!) {
        const key = d.name + r.id
        if (!hay.has(key)) hay.set(key, new Set(words(`${d.name} ${r.name} ${r.cuisine}`)))
        const set = hay.get(key)!
        const hits = tokens.filter((t) => set.has(t)).length
        const blocks = dishBlocks(d, profile)
        rows.push({ r, d, eta: d.prep_minutes + travel, hits, safe: !blocks.length })
        if (tokens.length && hits === tokens.length && (!cuisine || r.cuisine === cuisine))
          for (const b of blocks) {
            const e = blocked.get(b.reason) ?? { count: 0, example: safeName(d.name) }
            e.count++
            blocked.set(b.reason, e)
          }
      }
    }

    const matchesText = (x: Row) => x.hits === tokens.length && (!cuisine || x.r.cuisine === cuisine)
    const withinLimits = (x: Row) =>
      (f.max_price == null || x.d.price <= f.max_price) && (f.min_rating == null || x.r.rating >= f.min_rating) &&
      (f.max_eta_minutes == null || x.eta <= f.max_eta_minutes) &&
      (f.min_spice == null || x.d.spice_level >= f.min_spice) && (f.max_spice == null || x.d.spice_level <= f.max_spice)
    const score = (x: Row) => x.d.rating + x.r.rating / 2 - x.eta / 40
    const order: Record<string, (a: Row, b: Row) => number> = {
      best: (a, b) => score(b) - score(a), price: (a, b) => a.d.price - b.d.price || score(b) - score(a),
      rating: (a, b) => b.r.rating - a.r.rating || score(b) - score(a), eta: (a, b) => a.eta - b.eta || score(b) - score(a),
    }
    const cmp = order[f.sort_by ?? 'best']
    const flat = (x: Row) => ({ ...this.dishView(x.d, x.eta - x.d.prep_minutes), restaurant_id: x.r.id, restaurant_name: safeName(x.r.name) })

    const safe = rows.filter((x) => x.safe)
    const hits = safe.filter((x) => matchesText(x) && withinLimits(x)).sort(cmp)
    const grouped = new Map<string, Row[]>()
    for (const x of hits) grouped.set(x.r.id, [...(grouped.get(x.r.id) ?? []), x])
    const restaurants = [...grouped.values()].slice(0, f.limit ?? 5).map((g) => ({
      ...this.restaurantView(g[0].r, user),
      matching_dishes: g.slice(0, 4).map((x) => this.dishView(x.d, x.eta - x.d.prep_minutes)),
    }))

    // Nothing fits: say what is close, and label which limit it breaks, so nobody has to guess.
    const alternatives = hits.length ? undefined : {
      same_request_outside_limits: safe.filter((x) => matchesText(x) && !withinLimits(x))
        .sort((a, b) => a.d.price - b.d.price || a.eta - b.eta).slice(0, 3).map(flat),
      different_dishes_within_limits: safe.filter((x) => !matchesText(x) && withinLimits(x))
        .sort((a, b) => b.hits - a.hits || cmp(a, b)).slice(0, 5).map(flat),
    }
    return {
      city: user.city,
      applied: { diet: profile.diet, exclude_allergens: profile.allergens },
      total_matching_dishes: hits.length,
      restaurants,
      hidden_for_safety: [...blocked].map(([reason, b]) => ({ reason, ...b })),
      ...(alternatives && { alternatives }),
      ...(tokens.length && !hits.length ? { similar_restaurant_names: this.similarNames(pool, tokens) } : {}),
    }
  }

  /** "Spice House 7" does not exist, but "Dosa Junction 7" might be what was meant. */
  private similarNames(pool: Restaurant[], tokens: string[]) {
    return pool
      .map((r) => ({ r, n: words(r.name).filter((w) => tokens.includes(w)).reduce((s, w) => s + (/^\d+$/.test(w) ? 2 : 1), 0) }))
      .filter((x) => x.n > 0).sort((a, b) => b.n - a.n).slice(0, 3)
      .map(({ r }) => ({ restaurant_id: r.id, name: safeName(r.name) }))
  }
}
