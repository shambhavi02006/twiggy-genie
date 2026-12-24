import { CITIES } from './geo.ts'
import type { User } from './users.ts'

const weatherCache = new Map<string, { at: number; value: Weather | null }>()
interface Weather { temp: number; raining: boolean }

/** Open-Meteo needs no key. Only the city centre is sent, never the user's address. */
async function cityWeather(city: string): Promise<Weather | null> {
  const hit = weatherCache.get(city)
  if (hit && Date.now() - hit.at < 30 * 60_000) return hit.value
  const { lat, lng } = Object.values(CITIES[city])[0]
  let value: Weather | null = null
  try {
    const res = await fetch(`https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lng}&current=temperature_2m,precipitation`, { signal: AbortSignal.timeout(1500) })
    const { current } = (await res.json()) as any
    if (typeof current?.temperature_2m === 'number') value = { temp: current.temperature_2m, raining: current.precipitation > 0 }
  } catch { /* the time of day is enough */ }
  weatherCache.set(city, { at: Date.now(), value })
  return value
}

export function pickSuggestions(hour: number, weather: Weather | null, user: Pick<User, 'diet'>): { heading: string; prompts: string[] } {
  const meat = user.diet === 'nonveg'
  const slot =
    hour >= 5 && hour < 11 ? { heading: 'Good morning. Breakfast?', prompts: ['Idli sambar, not too spicy', 'A dosa that gets here fast'] }
    : hour >= 11 && hour < 16 ? { heading: 'Time for lunch?', prompts: [meat ? 'Chicken biryani for two' : 'Veg biryani for two', 'A light lunch under 300'] }
    : hour >= 16 && hour < 19 ? { heading: 'Evening snack?', prompts: ['Some chaat under 250', 'Kuch meetha mangwao, under 300'] }
    : hour >= 19 && hour < 23 ? { heading: 'What’s for dinner?', prompts: [meat ? 'Butter chicken for dinner' : 'Something spicy for dinner under 400', 'A healthy dinner, low spice'] }
    : { heading: 'Up late?', prompts: ['A quick late-night snack', 'Something sweet under 250'] }
  if (weather?.raining) return { heading: 'It’s raining. Something hot?', prompts: ['Hot and spicy street food', ...slot.prompts] }
  if (weather && weather.temp >= 33) return { heading: `${Math.round(weather.temp)}° outside. Keep it light?`, prompts: ['A cold dessert under 300', ...slot.prompts] }
  if (weather && weather.temp <= 16) return { heading: `${Math.round(weather.temp)}° outside. Something warm?`, prompts: ['A warm, filling dinner', ...slot.prompts] }
  return slot
}

export async function suggestionsFor(user: User) {
  const hour = Number(new Date().toLocaleString('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', hour12: false }))
  return pickSuggestions(hour % 24, await cityWeather(user.city), user)
}
