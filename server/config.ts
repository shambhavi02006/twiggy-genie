import path from 'node:path'

const env = process.env
export const ROOT = path.resolve(import.meta.dirname, '..')

export const config = {
  port: Number(env.PORT || 3000),
  publicUrl: env.PUBLIC_URL || env.RENDER_EXTERNAL_URL || '',
  databaseUrl: env.DATABASE_URL || '',
  dataDir: env.DATA_DIR || path.join(ROOT, '.data', 'pg'),
  datasetDir: path.join(ROOT, 'twiggy_genie_v1'),
  webDir: path.join(ROOT, 'web', 'dist'),
  trustProxy: Number(env.TRUST_PROXY || 0),
  production: env.NODE_ENV === 'production',
  simSpeed: Number(env.SIM_SPEED || 1),
}

/** Orders above this need a second, separate confirmation. */
export const HIGH_VALUE_LIMIT = 2000
export const CONFIRMATION_TTL_MS = 10 * 60_000
export const MAX_QUANTITY = 50
