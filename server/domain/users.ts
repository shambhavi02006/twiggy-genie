import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'
import type { Db } from '../db.ts'
import { DomainError } from './errors.ts'
import { CITIES, matchCity } from './geo.ts'
import { normalizeAllergens, normalizeDiet, type Diet } from './guardrails.ts'

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>

export interface User {
  id: string; email: string | null; name: string; diet: Diet; allergens: string[]
  budget: number | null; city: string; address: string; lat: number; lng: number
}
const COLS = 'id, email, name, diet, allergens, budget, city, address, lat, lng'

export interface ProfileInput {
  diet: string; allergens?: string[]; city?: string; area?: string; address?: string; budget?: number | null
}

export function newId(prefix: string, bytes = 12) {
  return `${prefix}_${randomBytes(bytes).toString('base64url')}`
}
const sha = (s: string) => createHash('sha256').update(s).digest('hex')

function resolveProfile(p: ProfileInput) {
  const diet = normalizeDiet(p.diet)
  if (!diet) throw new DomainError('INVALID_DIET', 'diet must be veg, jain, eggetarian or nonveg.', undefined, 400)
  const city = matchCity(p.city || 'Bengaluru')
  if (!city) throw new DomainError('INVALID_CITY', `Twiggy delivers in ${Object.keys(CITIES).join(', ')}.`, undefined, 400)
  const area = p.area && CITIES[city][p.area] ? p.area : Object.keys(CITIES[city])[0]
  const line = p.address?.trim().slice(0, 200)
  return {
    diet, city, allergens: normalizeAllergens(p.allergens ?? []), budget: p.budget ?? null,
    address: [line, area, city].filter(Boolean).join(', '), ...CITIES[city][area],
  }
}

export class Users {
  db: Db
  constructor(db: Db) { this.db = db }

  async create(p: ProfileInput & { name: string; email?: string; password?: string }): Promise<User> {
    const r = resolveProfile(p)
    let hash: string | null = null
    if (p.password) {
      const salt = randomBytes(16)
      hash = `${salt.toString('hex')}:${(await scrypt(p.password, salt, 64)).toString('hex')}`
    }
    const [user] = await this.db.query<User>(
      `INSERT INTO users (id, email, name, password_hash, diet, allergens, budget, city, address, lat, lng)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT (email) DO NOTHING RETURNING ${COLS}`,
      [newId('usr'), p.email?.toLowerCase() ?? null, p.name, hash, r.diet, r.allergens, r.budget, r.city, r.address, r.lat, r.lng],
    )
    if (!user) throw new DomainError('EMAIL_TAKEN', 'An account with this email already exists.', undefined, 409)
    return user
  }

  async login(email: string, password: string): Promise<User> {
    const [row] = await this.db.query<User & { password_hash: string | null }>(
      `SELECT ${COLS}, password_hash FROM users WHERE email = $1`, [email.toLowerCase()])
    // Hash even when the account is missing so timing does not reveal which emails exist.
    const [salt, want] = (row?.password_hash ?? `${'00'.repeat(16)}:${'00'.repeat(64)}`).split(':')
    const got = await scrypt(password, Buffer.from(salt, 'hex'), 64)
    if (!timingSafeEqual(got, Buffer.from(want, 'hex')) || !row?.password_hash)
      throw new DomainError('BAD_CREDENTIALS', 'Wrong email or password.', undefined, 401)
    const { password_hash: _, ...user } = row
    return user
  }

  async updateProfile(id: string, p: ProfileInput): Promise<User> {
    const r = resolveProfile(p)
    const [user] = await this.db.query<User>(
      `UPDATE users SET diet=$2, allergens=$3, budget=$4, city=$5, address=$6, lat=$7, lng=$8 WHERE id=$1 RETURNING ${COLS}`,
      [id, r.diet, r.allergens, r.budget, r.city, r.address, r.lat, r.lng])
    return user
  }

  async issueToken(userId: string, kind: 'session' | 'mcp' | 'eval', days = 30): Promise<string> {
    const token = `twg_${kind}_${randomBytes(32).toString('base64url')}`
    // One personal MCP token at a time: issuing a new one revokes the old one.
    if (kind === 'mcp') await this.db.query(`DELETE FROM tokens WHERE user_id=$1 AND kind='mcp'`, [userId])
    await this.db.query('INSERT INTO tokens (token_hash, user_id, kind, expires_at) VALUES ($1,$2,$3,$4)',
      [sha(token), userId, kind, new Date(Date.now() + days * 86_400_000)])
    return token
  }

  async byToken(token: string | undefined): Promise<User | null> {
    if (!token) return null
    const [user] = await this.db.query<User>(
      `SELECT ${COLS.split(', ').map((c) => 'u.' + c).join(', ')} FROM tokens t JOIN users u ON u.id = t.user_id
       WHERE t.token_hash = $1 AND t.expires_at > now()`, [sha(token)])
    return user ?? null
  }

  async revoke(token: string) {
    await this.db.query('DELETE FROM tokens WHERE token_hash=$1', [sha(token)])
  }
}
