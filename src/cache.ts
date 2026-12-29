import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { dirname, join, normalize, resolve } from 'node:path'
import type { MetadataStore, ArtifactMeta } from './store.js'
import type { RenderRequest, RenderOutput } from './renderer.js'

export interface RenderExecutor {
  render(req: RenderRequest): Promise<RenderOutput>
}

export interface CacheRenderResult {
  meta: ArtifactMeta
  buffer: Buffer
  cacheHit: boolean
}

export interface PublicArtifactResult {
  meta: ArtifactMeta
  buffer: Buffer
}

export class ArtifactCacheManager {
  private readonly rootDir: string
  private readonly inFlight = new Map<string, Promise<CacheRenderResult>>()
  private cleanupTimer: NodeJS.Timeout | null = null

  constructor(
    cacheDir: string,
    private readonly store: MetadataStore,
    private readonly renderer: RenderExecutor,
    private readonly maxTtlSeconds: number,
    private readonly cleanupIntervalMs: number,
  ) {
    this.rootDir = resolve(cacheDir)
  }

  startCleanupTimer(): void {
    if (this.cleanupTimer) return
    this.cleanupTimer = setInterval(() => {
      void this.cleanupExpired().catch(() => undefined)
    }, this.cleanupIntervalMs)
    this.cleanupTimer.unref()
  }

  stopCleanupTimer(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer)
      this.cleanupTimer = null
    }
  }

  async renderOrGet(
    req: RenderRequest,
    cacheKey: string,
    ttlSeconds: number,
  ): Promise<CacheRenderResult> {
    const now = Date.now()
    const existing = await this.store.getByCacheKey(cacheKey)
    if (existing && existing.expiresAtMs > now) {
      const buffer = await this.readSafeFile(existing.relativePath)
      if (buffer) {
        return { meta: existing, buffer, cacheHit: true }
      }
      await this.store.deleteByArtifactId(existing.artifactId)
    }

    const pending = this.inFlight.get(cacheKey)
    if (pending) {
      return pending
    }

    const task = this.renderAndPersist(req, cacheKey, ttlSeconds)
    this.inFlight.set(cacheKey, task)
    try {
      return await task
    } finally {
      this.inFlight.delete(cacheKey)
    }
  }

  async readPublicArtifact(artifactId: string): Promise<PublicArtifactResult | null> {
    if (!/^[a-f0-9]{32}$/.test(artifactId)) {
      return null
    }
    const meta = await this.store.getByArtifactId(artifactId)
    if (!meta || meta.expiresAtMs <= Date.now()) {
      if (meta) {
        await this.store.deleteByArtifactId(meta.artifactId)
        await this.deleteSafeFile(meta.relativePath)
      }
      return null
    }
    const buffer = await this.readSafeFile(meta.relativePath)
    if (!buffer) {
      await this.store.deleteByArtifactId(meta.artifactId)
      return null
    }
    return { meta, buffer }
  }

  async cleanupExpired(nowMs = Date.now()): Promise<number> {
    const expired = await this.store.findExpired(nowMs, 500)
    let removed = 0
    for (const item of expired) {
      await this.store.deleteByArtifactId(item.artifactId)
      await this.deleteSafeFile(item.relativePath)
      removed += 1
    }
    return removed
  }

  async cachedCount(): Promise<number> {
    return this.store.count()
  }

  private async renderAndPersist(
    req: RenderRequest,
    cacheKey: string,
    ttlSeconds: number,
  ): Promise<CacheRenderResult> {
    const output = await this.renderer.render(req)
    const boundedTtl = Math.max(10, Math.min(this.maxTtlSeconds, Math.floor(ttlSeconds)))
    const now = Date.now()
    const artifactId = randomBytes(16).toString('hex')
    const ext = output.contentType === 'image/webp' ? 'webp' : 'png'
    const relativePath = join(artifactId.slice(0, 2), `${artifactId}.${ext}`)
    const fullPath = this.resolveSafePath(relativePath)

    await mkdir(dirname(fullPath), { recursive: true })
    const tmpPath = `${fullPath}.${randomBytes(4).toString('hex')}.tmp`
    await writeFile(tmpPath, output.buffer)
    await rename(tmpPath, fullPath)

    const meta: ArtifactMeta = {
      artifactId,
      cacheKey,
      relativePath,
      contentType: output.contentType,
      sizeBytes: output.buffer.byteLength,
      expiresAtMs: now + boundedTtl * 1000,
      createdAtMs: now,
    }
    await this.store.put(meta)
    return { meta, buffer: output.buffer, cacheHit: false }
  }

  private resolveSafePath(relativePath: string): string {
    const candidate = resolve(this.rootDir, normalize(relativePath))
    if (!candidate.startsWith(this.rootDir)) {
      throw new Error('Unsafe cache path')
    }
    return candidate
  }

  private async readSafeFile(relativePath: string): Promise<Buffer | null> {
    try {
      const fullPath = this.resolveSafePath(relativePath)
      return await readFile(fullPath)
    } catch {
      return null
    }
  }

  private async deleteSafeFile(relativePath: string): Promise<void> {
    try {
      const fullPath = this.resolveSafePath(relativePath)
      await unlink(fullPath)
    } catch {
      // Ignore already deleted files.
    }
  }
}
