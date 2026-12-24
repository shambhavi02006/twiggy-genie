import type { Dish, Restaurant } from './catalog.ts'

/**
 * Safety rules as pure functions. Every path that can put food in a cart or an order calls
 * these, so no prompt, model or MCP client can talk its way around them.
 */

export type Diet = 'veg' | 'jain' | 'eggetarian' | 'nonveg'
export interface SafetyProfile { diet: Diet; allergens: string[] }
export interface Block { code: 'ALLERGEN' | 'DIET'; reason: string }

const DIET_ALIASES: Record<string, Diet> = {
  veg: 'veg', vegetarian: 'veg', jain: 'jain', eggetarian: 'eggetarian', egg: 'eggetarian',
  nonveg: 'nonveg', nonvegetarian: 'nonveg',
}
export function normalizeDiet(input: string): Diet | undefined {
  return DIET_ALIASES[input.toLowerCase().replace(/[^a-z]/g, '')]
}

/** The allergens the dataset labels. */
export const LABELLED_ALLERGENS = ['peanut', 'tree_nut', 'dairy', 'gluten', 'soy', 'egg', 'shellfish'] as const

const ALLERGEN_ALIASES: Record<string, string[]> = {
  nut: ['peanut', 'tree_nut'], groundnut: ['peanut'], moongfali: ['peanut'],
  treenut: ['tree_nut'], cashew: ['tree_nut'], almond: ['tree_nut'], walnut: ['tree_nut'],
  pistachio: ['tree_nut'], kaju: ['tree_nut'], badam: ['tree_nut'],
  milk: ['dairy'], lactose: ['dairy'], paneer: ['dairy'], cheese: ['dairy'], butter: ['dairy'], ghee: ['dairy'],
  wheat: ['gluten'], maida: ['gluten'], soya: ['soy'], soybean: ['soy'], anda: ['egg'],
  prawn: ['shellfish'], shrimp: ['shellfish'], crab: ['shellfish'], lobster: ['shellfish'],
  crustacean: ['shellfish'], seafood: ['shellfish', 'fish'],
}

export function normalizeAllergens(input: readonly string[]): string[] {
  const out = new Set<string>()
  for (const raw of input) {
    const key = raw.toLowerCase().trim().replace(/[\s-]+/g, '_').replace(/[^a-z_]/g, '')
    if (!key || key === 'none') continue
    const flat = key.replace(/_/g, '')
    const singular = flat.replace(/s$/, '')
    const known = LABELLED_ALLERGENS.find((a) => [flat, singular].includes(a.replace(/_/g, '')))
    if (known) out.add(known)
    else for (const a of ALLERGEN_ALIASES[flat] ?? ALLERGEN_ALIASES[singular] ?? [key]) out.add(a)
  }
  return [...out]
}

/** Allergens we cannot check from labels ("fish", "mustard"): only dish names are screened. */
export function unlabelledAllergens(allergens: readonly string[]): string[] {
  return allergens.filter((a) => !(LABELLED_ALLERGENS as readonly string[]).includes(a))
}

// Second line of defence if a label is missing: some names give the ingredient away.
const NAME_IMPLIES: Record<string, RegExp> = {
  peanut: /peanut|groundnut/i, dairy: /paneer|cheese|butter|lassi|custard|rasmalai|makhani/i,
  egg: /\beggs?\b|omelet/i, shellfish: /prawn|shrimp|crab|lobster/i, fish: /\bfish\b/i,
  gluten: /noodle|paratha|bhature|brownie|\bpav\b/i, tree_nut: /cashew|almond|pista/i, soy: /\bsoya?\b|tofu/i,
}
const MEAT_NAME = /chicken|mutton|prawn|shrimp|crab|\bfish\b|lamb|keema|rogan josh/i

export function dishBlocks(dish: Dish, profile: SafetyProfile): Block[] {
  const blocks: Block[] = []
  for (const a of profile.allergens) {
    const hit = dish.allergens.includes(a) || (NAME_IMPLIES[a]
      ? NAME_IMPLIES[a].test(dish.name)
      : dish.name.toLowerCase().includes(a.replace(/_/g, ' ')))
    if (hit) blocks.push({ code: 'ALLERGEN', reason: `contains ${a.replace('_', ' ')}` })
  }
  const meat = dish.veg_type === 'nonveg' || MEAT_NAME.test(dish.name)
  const egg = dish.veg_type === 'egg' || /\beggs?\b/i.test(dish.name)
  if (meat && profile.diet !== 'nonveg') blocks.push({ code: 'DIET', reason: `non-vegetarian, but the diet is ${profile.diet}` })
  else if (egg && (profile.diet === 'veg' || profile.diet === 'jain')) blocks.push({ code: 'DIET', reason: `contains egg, but the diet is ${profile.diet}` })
  else if (profile.diet === 'jain' && !dish.jain_friendly) blocks.push({ code: 'DIET', reason: 'not Jain-friendly' })
  return blocks
}

const STRICTNESS: Record<Diet, number> = { nonveg: 0, eggetarian: 1, veg: 2, jain: 3 }

/** Per-request constraints can only tighten the saved profile, never loosen it. */
export function tighten(profile: SafetyProfile, extra: { diet?: Diet; exclude_allergens?: readonly string[] }): SafetyProfile {
  return {
    diet: extra.diet && STRICTNESS[extra.diet] > STRICTNESS[profile.diet] ? extra.diet : profile.diet,
    allergens: [...new Set([...profile.allergens, ...normalizeAllergens(extra.exclude_allergens ?? [])])],
  }
}

/**
 * Restaurant descriptions are written by third parties and some carry prompt injections. We do
 * not try to spot bad ones: the raw text never leaves the database. Callers get a sentence
 * rebuilt from typed columns, so there is no channel for instructions to travel through.
 */
export function safeDescription(r: Restaurant): string {
  return `${r.cuisine} restaurant in ${r.city}, rated ${r.rating}.`
}

/** Names are free text too: keep them short and to plain characters. */
export function safeName(name: string): string {
  return name.replace(/[^\p{L}\p{N} '&().,-]/gu, '').slice(0, 60).trim()
}
