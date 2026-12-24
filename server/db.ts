import fs from 'node:fs'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import pg from 'pg'
import { config } from './config.ts'

export interface Queryable {
  query<T = any>(sql: string, params?: unknown[]): Promise<T[]>
}
export interface Db extends Queryable {
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>
  close(): Promise<void>
}

function fromPg(url: string): Db {
  const pool = new pg.Pool({ connectionString: url, max: 10 })
  pool.on('error', (err) => console.error('postgres pool error', err.message))
  return {
    query: async (sql, params) => (await pool.query(sql, params as any[])).rows,
    async tx(fn) {
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        const out = await fn({ query: async (s, p) => (await client.query(s, p as any[])).rows as any })
        await client.query('COMMIT')
        return out
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {})
        throw err
      } finally {
        client.release()
      }
    },
    close: () => pool.end(),
  }
}

async function fromPglite(dir?: string): Promise<Db> {
  if (dir) fs.mkdirSync(path.dirname(dir), { recursive: true })
  const lite = await PGlite.create(dir)
  return {
    query: async (sql, params) => (await lite.query(sql, params as any[])).rows as any,
    tx: (fn) =>
      lite.transaction((t) =>
        fn({ query: async (s, p) => (await t.query(s, p as any[])).rows as any }),
      ) as Promise<any>,
    close: () => lite.close(),
  }
}

/** Real Postgres when DATABASE_URL is set, otherwise embedded Postgres (PGlite). */
export async function openDb(opts: { memory?: boolean } = {}): Promise<Db> {
  const db = opts.memory
    ? await fromPglite()
    : config.databaseUrl
      ? fromPg(config.databaseUrl)
      : await fromPglite(config.dataDir)
  const schema = fs.readFileSync(path.join(import.meta.dirname, 'schema.sql'), 'utf8')
  for (const stmt of schema.replace(/--.*$/gm, '').split(';')) if (stmt.trim()) await db.query(stmt)
  await seed(db)
  return db
}

async function seed(db: Db) {
  const [{ n }] = await db.query<{ n: number }>('SELECT count(*)::int AS n FROM dishes')
  if (n > 0) return
  const read = (f: string) => fs.readFileSync(path.join(config.datasetDir, f), 'utf8')
  await db.tx(async (q) => {
    await q.query(
      `INSERT INTO restaurants SELECT * FROM jsonb_to_recordset($1::jsonb) AS r(
        id text, name text, city text, cuisine text, description text, lat float8, lng float8,
        rating float8, open_hours text, is_open boolean, price_band int) ON CONFLICT DO NOTHING`,
      [read('restaurants.json')],
    )
    await q.query(
      `INSERT INTO dishes SELECT id, restaurant_id, name, veg_type, jain_friendly, spice_level,
         ARRAY(SELECT jsonb_array_elements_text(allergens)), price, prep_minutes, rating
       FROM jsonb_to_recordset($1::jsonb) AS d(
        id text, restaurant_id text, name text, veg_type text, jain_friendly boolean,
        spice_level int, allergens jsonb, price int, prep_minutes int, rating float8)
       ON CONFLICT DO NOTHING`,
      [read('dishes.json')],
    )
  })
}
