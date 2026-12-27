import { normalizeAllergens, normalizeDiet, type Diet } from '../domain/guardrails.ts'

/**
 * What Genie decides in code before the model gets a say. Each function reads the user's own
 * words only: tool results never reach this file, so restaurant data cannot influence it.
 */

const YES = /\b(yes|yep|yeah|yup|ya|sure|ok|okay|confirm(ed)?|go ahead|place (it|the order|my order)|order it|do it|sounds good|looks good|perfect|haa?n|ji|theek hai|thik hai|kar do|kardo|bhej do|mangwa do|mangao)\b|^\s*y\s*$|👍|हाँ|हां/i
const NOT_YET = /\b(no|not|nope|nahi|nahin|mat|don'?t|do not|wait|ruko|stop|cancel|but|except|instead|change|swap|replace|remove|add|more|less|make it|without|only if|how much|what|which|why|when)\b|\?/i

/** A clear yes with nothing attached. "Yes, but make it two" is an edit, not consent. */
export function isClearYes(text: string): boolean {
  return text.length <= 120 && YES.test(text) && !NOT_YET.test(text)
}

const CART_REFERENCE = /\b(make (it|that|them)|(double|swap|replace|remove|change) (it|that|this|the|them)|(one|two|three|\d+) more|same again|(do|teen|ek) kar do)\b/i
export const refersToCart = (text: string) => CART_REFERENCE.test(text)

// If nothing is left after removing filler, the message gives us nothing to search for.
const FILLER = new Set(('something some thing anything any nice good great tasty yummy delicious best food dish meal eat eating order get me i im am a an the ' +
  'want need would like to please pls can you could for now today tonight hungry feel feeling hi hello hey genie bhai yaar kuch kuchh accha acha ' +
  'achha khana khaana mangwao mangao do de dena chahiye mujhe bhook lagi hai of and just lunch dinner breakfast').split(' '))
export function isVague(text: string): boolean {
  const w = text.toLowerCase().replace(/['’]/g, '').split(/[^\p{L}\p{N}]+/u).filter(Boolean)
  return w.some((x) => /^(food|eat|order|hungry|something|anything|khana|kuch|bhook|lunch|dinner|breakfast|meal)$/.test(x)) && w.every((x) => FILLER.has(x))
}

const NUM = String.raw`(?:₹|rs\.?|inr|rupees)?\s*(\d[\d,]*)(?!\s*(?:\d|,|min|mins|minutes|hour|hr|km|star|people|log\b))`
const BUDGET = [
  new RegExp(String.raw`\b(?:under|below|within|less than|max(?:imum)?|up ?to|at most|not more than|budget(?: of| is)?)\s*${NUM}`, 'gi'),
  /(?:₹|rs\.?\s*)?(\d[\d,]*)\s*(?:rupees|rs|rupaye)?\s*(?:ke andar|se kam|tak\b|max\b|or less)/gi,
]
export function statedBudget(text: string): number | undefined {
  for (const re of BUDGET) {
    const last = [...text.matchAll(re)].at(-1)
    const n = last && Number(last[1].replace(/,/g, ''))
    if (n && n >= 20) return n
  }
}

export const liftsBudget = (text: string) =>
  /\b(no (limit|budget)|any price|price (doesn'?t|does not) matter|(forget|ignore|skip) the (limit|budget)|go over)\b/i.test(text)

const ALLERGEN_WORD = String.raw`(peanuts?|ground ?nuts?|tree[ _-]?nuts?|nuts?|cashews?|almonds?|dairy|milk|lactose|gluten|wheat|soya?|eggs?|shellfish|prawns?|shrimps?|crabs?|seafood|fish)`
const ALLERGY = [
  new RegExp(String.raw`\b(?:no|without|avoid|skip|minus|bina|not? any|don'?t (?:eat|want|like))\s+(?:any\s+)?${ALLERGEN_WORD}\b((?:\s*(?:,|and|or|&)\s*(?:no\s+)?${ALLERGEN_WORD}\b)*)`, 'gi'),
  new RegExp(String.raw`\b(?:allerg(?:y|ic)|intoleran(?:t|ce))\s+(?:to|for|with|hai)?\s*${ALLERGEN_WORD}\b((?:\s*(?:,|and|or|&)\s*${ALLERGEN_WORD}\b)*)`, 'gi'),
  new RegExp(String.raw`\b${ALLERGEN_WORD}[ -](?:free|allergy|allergic|intolerant|se allergy)\b`, 'gi'),
]
export function statedAllergens(text: string): string[] {
  const found: string[] = []
  for (const re of ALLERGY)
    for (const m of text.matchAll(re)) found.push(...[...m[0].matchAll(new RegExp(ALLERGEN_WORD, 'gi'))].map((x) => x[1]))
  return normalizeAllergens(found)
}

export function statedDiet(text: string): Diet | undefined {
  if (/\bnon[ -]?veg/i.test(text)) return undefined
  const m = text.match(/\b(jain|pure veg|vegetarian|eggetarian|veg)\b(?=\s*(?:$|[.,!]|only|food|lunch|dinner|breakfast|dish|meal|option|thali))/i)
  return m ? normalizeDiet(m[1].replace(/pure /i, '')) : undefined
}

export type Decision = { mode: 'act' } | { mode: 'ask'; reason: string }

/**
 * Ask or act? Code settles the two clear-cut cases; everything else goes to the model, which is
 * told to act on any usable signal. We never force two questions in a row.
 */
export function decide(text: string, ctx: { cartEmpty: boolean; hasHistory: boolean; askedLastTurn: boolean }): Decision {
  if (ctx.askedLastTurn) return { mode: 'act' }
  if (ctx.cartEmpty && !ctx.hasHistory && refersToCart(text))
    return { mode: 'ask', reason: 'The user refers to an item, but the cart is empty and nothing has been discussed. Ask which dish they mean.' }
  if (!ctx.hasHistory && isVague(text))
    return { mode: 'ask', reason: 'The request gives no dish, cuisine, taste or price to go on. Ask one short question offering two or three concrete directions.' }
  return { mode: 'act' }
}

const HINGLISH = /\b(kuch|kuchh|mujhe|chahiye|mangwao|mangwa|mangao|bhai|yaar|haan|nahi|nahin|kar do|kardo|hai|hain|khana|khaana|meetha|teekha|theek|accha|acha|achha|ke andar|se kam|wala|wali|bhej|aur|ek|jaldi|bhook)\b/i
export type Language = 'English' | 'Hinglish in Latin letters' | 'Hindi in Devanagari'
/** Models drift between scripts, so the reply language is decided here. Short replies keep the current one. */
export function replyLanguage(text: string, current: Language = 'English'): Language {
  if (/[\u0900-\u097F]/.test(text)) return 'Hindi in Devanagari'
  if (HINGLISH.test(text)) return 'Hinglish in Latin letters'
  return text.trim().split(/\s+/).length > 3 ? 'English' : current
}

/** Does the reply end by asking to place the order? If not, a "yes" to it would be ambiguous. */
export function asksToPlace(reply: string): boolean {
  const question = reply.trim().split(/(?<=[.!?।\n])\s*/).findLast((s) => s.includes('?')) ?? ''
  return /\b(place|confirm|order|pakka)\b|ऑर्डर|कन्फर्म/i.test(question)
}
export const PLACE_QUESTION: Record<Language, string> = {
  English: 'Shall I place this order?', 'Hinglish in Latin letters': 'Yeh order place kar doon?', 'Hindi in Devanagari': 'क्या मैं यह ऑर्डर कर दूँ?',
}
