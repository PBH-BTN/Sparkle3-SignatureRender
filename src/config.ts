export type MetadataStoreType = 'sqlite' | 'redis'
export type ImageFormat = 'webp' | 'png'

export interface AppConfig {
  host: string
  port: number
  trustProxy: boolean
  publicBaseUrl: string
  renderSecret: string
  allowedIps: string[]
  defaultFormat: ImageFormat
  webpQuality: number
  cacheDir: string
  cleanupIntervalMs: number
  maxTtlSeconds: number
  metadataStore: MetadataStoreType
  sqlitePath: string
  redisUrl: string
  redisPrefix: string
  maxConcurrency: number
  maxQueueSize: number
  queueTimeoutMs: number
  renderTimeoutMs: number
  readyWaitMs: number
  workerMaxUses: number
  maxWidth: number
  maxHeight: number
  maxBodyBytes: number
  timestampSkewMs: number
  nonceTtlMs: number
  chromiumExecutablePath?: string
}

function intEnv(env: NodeJS.ProcessEnv, key: string, fallback: number, min: number, max: number): number {
  const raw = env[key]?.trim()
  if (!raw) return fallback
  const parsed = Number.parseInt(raw, 10)
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
    throw new Error(`Invalid integer value for ${key}: ${raw} (expected ${min}..${max})`)
  }
  return parsed
}

function boolEnv(env: NodeJS.ProcessEnv, key: string, fallback: boolean): boolean {
  const raw = env[key]?.trim().toLowerCase()
  if (!raw) return fallback
  return raw === 'true' || raw === '1' || raw === 'yes'
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const renderSecret = env.RENDER_SECRET?.trim() ?? ''
  if (!renderSecret) {
    throw new Error('RENDER_SECRET environment variable is required')
  }
  if (env.NODE_ENV === 'production' && renderSecret.length < 16) {
    throw new Error('RENDER_SECRET must be at least 16 characters in production')
  }
  const allowedIps = (env.ALLOWED_IPS ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)

  const metadataStoreRaw = (env.METADATA_STORE?.trim().toLowerCase() || 'sqlite')
  if (metadataStoreRaw !== 'sqlite' && metadataStoreRaw !== 'redis') {
    throw new Error(`Invalid METADATA_STORE: ${metadataStoreRaw} (expected sqlite or redis)`)
  }
  const redisUrl = env.REDIS_URL?.trim() ?? ''
  if (metadataStoreRaw === 'redis' && !redisUrl) {
    throw new Error('REDIS_URL is required when METADATA_STORE=redis')
  }

  const defaultFormatRaw = (env.DEFAULT_FORMAT?.trim().toLowerCase() || 'webp')
  const defaultFormat: ImageFormat = defaultFormatRaw === 'png' ? 'png' : 'webp'
  const publicBaseUrl = (env.PUBLIC_BASE_URL?.trim() ?? '').replace(/\/+$/, '')

  const executablePath = env.CHROMIUM_EXECUTABLE_PATH?.trim()

  return {
    host: env.HOST?.trim() || '0.0.0.0',
    port: intEnv(env, 'PORT', 8787, 1, 65535),
    trustProxy: boolEnv(env, 'TRUST_PROXY', false),
    publicBaseUrl,
    renderSecret,
    allowedIps,
    defaultFormat,
    webpQuality: intEnv(env, 'WEBP_QUALITY', 82, 1, 100),
    cacheDir: env.CACHE_DIR?.trim() || './data/cache',
    cleanupIntervalMs: intEnv(env, 'CLEANUP_INTERVAL_MS', 60_000, 5_000, 3_600_000),
    maxTtlSeconds: intEnv(env, 'MAX_TTL_SECONDS', 86_400, 10, 604_800),
    metadataStore: metadataStoreRaw,
    sqlitePath: env.SQLITE_PATH?.trim() || './data/cache-meta.sqlite',
    redisUrl,
    redisPrefix: env.REDIS_PREFIX?.trim() || 'sparkle:htmlrender:',
    maxConcurrency: intEnv(env, 'MAX_CONCURRENCY', 4, 1, 64),
    maxQueueSize: intEnv(env, 'MAX_QUEUE_SIZE', 32, 0, 1024),
    queueTimeoutMs: intEnv(env, 'QUEUE_TIMEOUT_MS', 3000, 100, 60000),
    renderTimeoutMs: intEnv(env, 'RENDER_TIMEOUT_MS', 5000, 500, 60000),
    readyWaitMs: intEnv(env, 'READY_WAIT_MS', 1500, 50, 15000),
    workerMaxUses: intEnv(env, 'WORKER_MAX_USES', 200, 1, 10000),
    maxWidth: intEnv(env, 'MAX_WIDTH', 1600, 16, 4096),
    maxHeight: intEnv(env, 'MAX_HEIGHT', 1200, 16, 4096),
    maxBodyBytes: intEnv(env, 'MAX_BODY_BYTES', 2 * 1024 * 1024, 1024, 20 * 1024 * 1024),
    timestampSkewMs: intEnv(env, 'TIMESTAMP_SKEW_MS', 60_000, 1000, 600_000),
    nonceTtlMs: intEnv(env, 'NONCE_TTL_MS', 120_000, 5000, 900_000),
    chromiumExecutablePath: executablePath || undefined,
  }
}
