export interface Point { lat: number; lng: number }

/** Neighbourhoods a user can pick as their delivery location. The first is the city's default. */
export const CITIES: Record<string, Record<string, Point>> = {
  Bengaluru: {
    'MG Road': { lat: 12.9756, lng: 77.6068 }, Koramangala: { lat: 12.9352, lng: 77.6245 },
    Indiranagar: { lat: 12.9784, lng: 77.6408 }, Jayanagar: { lat: 12.9308, lng: 77.5838 },
    Hebbal: { lat: 13.0354, lng: 77.5988 },
  },
  Mumbai: {
    Bandra: { lat: 19.0596, lng: 72.8295 }, Andheri: { lat: 19.1136, lng: 72.8697 },
    Dadar: { lat: 19.0178, lng: 72.8478 }, Powai: { lat: 19.1176, lng: 72.906 },
    Kurla: { lat: 19.0726, lng: 72.8845 },
  },
  Delhi: {
    'Connaught Place': { lat: 28.6315, lng: 77.2167 }, 'Hauz Khas': { lat: 28.5494, lng: 77.2001 },
    'Karol Bagh': { lat: 28.6519, lng: 77.1909 }, Saket: { lat: 28.5245, lng: 77.2066 },
    'Lajpat Nagar': { lat: 28.5677, lng: 77.2433 },
  },
  Hyderabad: {
    'Banjara Hills': { lat: 17.4126, lng: 78.4482 }, Ameerpet: { lat: 17.4375, lng: 78.4483 },
    Charminar: { lat: 17.3616, lng: 78.4747 }, Secunderabad: { lat: 17.4399, lng: 78.4983 },
    Gachibowli: { lat: 17.4401, lng: 78.3489 },
  },
  Chennai: {
    'T. Nagar': { lat: 13.0418, lng: 80.2341 }, Adyar: { lat: 13.0012, lng: 80.2565 },
    'Anna Nagar': { lat: 13.085, lng: 80.2101 }, Mylapore: { lat: 13.0368, lng: 80.2676 },
    Velachery: { lat: 12.9815, lng: 80.218 },
  },
  Pune: {
    Shivajinagar: { lat: 18.5308, lng: 73.8475 }, 'Koregaon Park': { lat: 18.5362, lng: 73.894 },
    Kothrud: { lat: 18.5074, lng: 73.8077 }, 'Viman Nagar': { lat: 18.5679, lng: 73.9143 },
    Hadapsar: { lat: 18.5089, lng: 73.926 },
  },
}

export function matchCity(input: string): string | undefined {
  const s = input.trim().toLowerCase()
  const alias: Record<string, string> = { bangalore: 'Bengaluru', bombay: 'Mumbai', 'new delhi': 'Delhi', madras: 'Chennai' }
  return alias[s] ?? Object.keys(CITIES).find((c) => c.toLowerCase() === s)
}

export function distanceKm(a: Point, b: Point): number {
  const rad = Math.PI / 180
  const h =
    Math.sin(((b.lat - a.lat) * rad) / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(((b.lng - a.lng) * rad) / 2) ** 2
  return 2 * 6371 * Math.asin(Math.sqrt(h))
}

const ROAD_FACTOR = 1.3 // roads are longer than straight lines
const RIDER_KMPH = 25

export function travelMinutes(km: number): number {
  return Math.ceil(((km * ROAD_FACTOR) / RIDER_KMPH) * 60)
}
