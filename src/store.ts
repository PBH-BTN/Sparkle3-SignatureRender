import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { Redis } from 'ioredis'
import type { AppConfig } from './config.js'

export interface ArtifactMeta {
  artifactId: string
  cacheKey: string
  relativePath: string
  contentType: string
  sizeBytes: number
  expiresAtMs: number
  createdAtMs: number
}

export interface MetadataStore {
  readonly kind: 'sqlite' | 'redis'
  getByCacheKey(cacheKey: string): Promise<ArtifactMeta | null>
  getByArtifactId(artifactId: string): Promise<ArtifactMeta | null>
  put(meta: ArtifactMeta): Promise<void>
  deleteByArtifactId(artifactId: string): Promise<void>
  findExpired(nowMs: number, limit?: number): Promise<ArtifactMeta[]>
  count(): Promise<number>
  close(): Promise<void>
}

export class SqliteMetadataStore implements MetadataStore {
  readonly kind = 'sqlite' as const
  private readonly db: DatabaseSync
  private readonly stmtByCacheKey: ReturnType<DatabaseSync['prepare']>
  private readonly stmtByArtifactId: ReturnType<DatabaseSync['prepare']>
  private readonly stmtUpsert: ReturnType<DatabaseSync['prepare']>
  private readonly stmtDelete: ReturnType<DatabaseSync['prepare']>
  private readonly stmtExpired: ReturnType<DatabaseSync['prepare']>
  private readonly stmtCount: ReturnType<DatabaseSync['prepare']>

  constructor(sqlitePath: string) {
    if (sqlitePath !== ':memory:') {
      mkdirSync(dirname(sqlitePath), { recursive: true })
    }
    this.db = new DatabaseSync(sqlitePath)
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA temp_store = MEMORY;
      CREATE TABLE IF NOT EXISTS artifacts (
        artifact_id TEXT PRIMARY KEY,
        cache_key TEXT NOT NULL UNIQUE,
        relative_path TEXT NOT NULL,
        content_type TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        expires_at_ms INTEGER NOT NULL,
        created_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_artifacts_expires_at ON artifacts (expires_at_ms);
    `)
    this.stmtByCacheKey = this.db.prepare(
      'SELECT artifact_id, cache_key, relative_path, content_type, size_bytes, expires_at_ms, created_at_ms FROM artifacts WHERE cache_key = ?',
    )
    this.stmtByArtifactId = this.db.prepare(
      'SELECT artifact_id, cache_key, relative_path, content_type, size_bytes, expires_at_ms, created_at_ms FROM artifacts WHERE artifact_id = ?',
    )
    this.stmtUpsert = this.db.prepare(`
      INSERT INTO artifacts (artifact_id, cache_key, relative_path, content_type, size_bytes, expires_at_ms, created_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(cache_key) DO UPDATE SET
        artifact_id = excluded.artifact_id,
        relative_path = excluded.relative_path,
        content_type = excluded.content_type,
        size_bytes = excluded.size_bytes,
        expires_at_ms = excluded.expires_at_ms,
        created_at_ms = excluded.created_at_ms
    `)
    this.stmtDelete = this.db.prepare('DELETE FROM artifacts WHERE artifact_id = ?')
    this.stmtExpired = this.db.prepare(
      'SELECT artifact_id, cache_key, relative_path, content_type, size_bytes, expires_at_ms, created_at_ms FROM artifacts WHERE expires_at_ms <= ? ORDER BY expires_at_ms ASC LIMIT ?',
    )
    this.stmtCount = this.db.prepare('SELECT COUNT(*) AS cnt FROM artifacts')
  }

  async getByCacheKey(cacheKey: string): Promise<ArtifactMeta | null> {
    const row = this.stmtByCacheKey.get(cacheKey) as Record<string, unknown> | undefined
    return row ? this.mapRow(row) : null
  }

  async getByArtifactId(artifactId: string): Promise<ArtifactMeta | null> {
    const row = this.stmtByArtifactId.get(artifactId) as Record<string, unknown> | undefined
    return row ? this.mapRow(row) : null
  }

  async put(meta: ArtifactMeta): Promise<void> {
    this.stmtUpsert.run(
      meta.artifactId,
      meta.cacheKey,
      meta.relativePath,
      meta.contentType,
      meta.sizeBytes,
      meta.expiresAtMs,
      meta.createdAtMs,
    )
  }

  async deleteByArtifactId(artifactId: string): Promise<void> {
    this.stmtDelete.run(artifactId)
  }

  async findExpired(nowMs: number, limit = 500): Promise<ArtifactMeta[]> {
    const rows = this.stmtExpired.all(nowMs, limit) as Record<string, unknown>[]
    return rows.map((row) => this.mapRow(row))
  }

  async count(): Promise<number> {
    const row = this.stmtCount.get() as { cnt?: number } | undefined
    return Number(row?.cnt ?? 0)
  }

  async close(): Promise<void> {
    this.db.close()
  }

  private mapRow(row: Record<string, unknown>): ArtifactMeta {
    return {
      artifactId: String(row.artifact_id),
      cacheKey: String(row.cache_key),
      relativePath: String(row.relative_path),
      contentType: String(row.content_type),
      sizeBytes: Number(row.size_bytes),
      expiresAtMs: Number(row.expires_at_ms),
      createdAtMs: Number(row.created_at_ms),
    }
  }
}

export class RedisMetadataStore implements MetadataStore {
  readonly kind = 'redis' as const
  private readonly redis: Redis
  private readonly prefix: string

  constructor(redisUrl: string, prefix: string) {
    this.redis = new Redis(redisUrl, { maxRetriesPerRequest: 2 })
    this.prefix = prefix
  }

  private artKey(artifactId: string): string {
    return `${this.prefix}art:${artifactId}`
  }

  private cacheIdxKey(cacheKey: string): string {
    const hash = createHash('sha256').update(cacheKey).digest('hex')
    return `${this.prefix}key:${hash}`
  }

  private expirySetKey(): string {
    return `${this.prefix}exp`
  }

  async getByCacheKey(cacheKey: string): Promise<ArtifactMeta | null> {
    const artifactId = await this.redis.get(this.cacheIdxKey(cacheKey))
    if (!artifactId) return null
    return this.getByArtifactId(artifactId)
  }

  async getByArtifactId(artifactId: string): Promise<ArtifactMeta | null> {
    const raw = await this.redis.get(this.artKey(artifactId))
    if (!raw) return null
    try {
      return JSON.parse(raw) as ArtifactMeta
    } catch {
      return null
    }
  }

  async put(meta: ArtifactMeta): Promise<void> {
    const ttlMs = Math.max(1000, meta.expiresAtMs - Date.now())
    const pipeline = this.redis.multi()
    pipeline.set(this.artKey(meta.artifactId), JSON.stringify(meta), 'PX', ttlMs)
    pipeline.set(this.cacheIdxKey(meta.cacheKey), meta.artifactId, 'PX', ttlMs)
    pipeline.zadd(this.expirySetKey(), meta.expiresAtMs, JSON.stringify({
      artifactId: meta.artifactId,
      relativePath: meta.relativePath,
    }))
    await pipeline.exec()
  }

  async deleteByArtifactId(artifactId: string): Promise<void> {
    const existing = await this.getByArtifactId(artifactId)
    const pipeline = this.redis.multi()
    pipeline.del(this.artKey(artifactId))
    if (existing) {
      pipeline.del(this.cacheIdxKey(existing.cacheKey))
      pipeline.zrem(this.expirySetKey(), JSON.stringify({
        artifactId: existing.artifactId,
        relativePath: existing.relativePath,
      }))
    }
    await pipeline.exec()
  }

  async findExpired(nowMs: number, limit = 500): Promise<ArtifactMeta[]> {
    const members = await this.redis.zrangebyscore(this.expirySetKey(), '-inf', nowMs, 'LIMIT', 0, limit)
    if (members.length === 0) return []
    const expired: ArtifactMeta[] = []
    const pipeline = this.redis.multi()
    for (const member of members) {
      try {
        const parsed = JSON.parse(member) as { artifactId: string; relativePath: string }
        expired.push({
          artifactId: parsed.artifactId,
          cacheKey: '',
          relativePath: parsed.relativePath,
          contentType: 'image/webp',
          sizeBytes: 0,
          expiresAtMs: nowMs,
          createdAtMs: 0,
        })
      } catch {
        // Remove corrupted member below.
      }
      pipeline.zrem(this.expirySetKey(), member)
    }
    await pipeline.exec()
    return expired
  }

  async count(): Promise<number> {
    return this.redis.zcard(this.expirySetKey())
  }

  async close(): Promise<void> {
    await this.redis.quit()
  }
}

export function createMetadataStore(config: AppConfig): MetadataStore {
  if (config.metadataStore === 'redis') {
    return new RedisMetadataStore(config.redisUrl, config.redisPrefix)
  }
  return new SqliteMetadataStore(config.sqlitePath)
}
