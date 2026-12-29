import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { afterEach, describe, expect, it } from 'vitest'
import { HEADER_NONCE, HEADER_SIGNATURE, HEADER_TIMESTAMP, signRequest } from '../src/auth.js'
import { ArtifactCacheManager } from '../src/cache.js'
import { loadConfig } from '../src/config.js'
import { encodeImageOutput } from '../src/renderer.js'
import { createServer } from '../src/server.js'
import { SqliteMetadataStore } from '../src/store.js'

const SECRET = 'test-cache-secret-1234567890'
const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sigrender-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

function authHeaders(method: string, path: string, body: Buffer, nonce: string) {
  const ts = String(Date.now())
  return {
    [HEADER_TIMESTAMP]: ts,
    [HEADER_NONCE]: nonce,
    [HEADER_SIGNATURE]: signRequest(SECRET, method, path, ts, nonce, body),
  }
}

describe('cache and webp delivery', () => {
  it('encodes PNG buffers to WebP with sharp', async () => {
    const png = await sharp({
      create: { width: 32, height: 16, channels: 4, background: { r: 20, g: 120, b: 220, alpha: 0.8 } },
    })
      .png()
      .toBuffer()
    const out = await encodeImageOutput(png, 'webp', 80)
    expect(out.contentType).toBe('image/webp')
    expect(out.buffer.subarray(0, 4).toString('ascii')).toBe('RIFF')
    expect(out.buffer.subarray(8, 12).toString('ascii')).toBe('WEBP')
  })

  it('stores artifacts in SQLite WAL + disk cache, serves /public/:file, and cleans expired entries', async () => {
    const dir = makeTempDir()
    const store = new SqliteMetadataStore(join(dir, 'meta.sqlite'))
    let renderCount = 0
    const png = await sharp({
      create: { width: 16, height: 16, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 1 } },
    })
      .png()
      .toBuffer()
    const fakePool = {
      async render(req: Parameters<ArtifactCacheManager['renderOrGet']>[0]) {
        renderCount += 1
        return encodeImageOutput(png, req.format, 80)
      },
      status() {
        return {
          browserConnected: true,
          activeRenders: 0,
          idleWorkers: 1,
          maxConcurrency: 2,
          queueDepth: 0,
          maxQueueSize: 4,
          totalRendered: renderCount,
          totalFailed: 0,
          avgRenderMs: 10,
        }
      },
      async close() {},
    }

    const cache = new ArtifactCacheManager(join(dir, 'cache'), store, fakePool, 3600, 60_000)
    const config = loadConfig({
      RENDER_SECRET: SECRET,
      PUBLIC_BASE_URL: 'https://render.example.com',
      CACHE_DIR: join(dir, 'cache'),
      METADATA_STORE: 'sqlite',
      SQLITE_PATH: join(dir, 'meta.sqlite'),
    })
    const app = createServer(config, fakePool, cache)

    const body = Buffer.from(
      JSON.stringify({
        html: '<div>Card</div>',
        width: 100,
        height: 40,
        cacheKey: 'sig:card:1',
        ttlSeconds: 60,
      }),
    )

    const first = await app.inject({
      method: 'POST',
      url: '/v1/render-store',
      payload: body,
      headers: { 'content-type': 'application/json', ...authHeaders('POST', '/v1/render-store', body, 'rs-nonce-1') },
    })
    expect(first.statusCode).toBe(200)
    const firstJson = first.json()
    expect(firstJson.cacheHit).toBe(false)
    expect(firstJson.contentType).toBe('image/webp')
    expect(firstJson.publicUrl).toMatch(/^https:\/\/render\.example\.com\/public\/[a-f0-9]{32}\.webp$/)
    expect(renderCount).toBe(1)

    const second = await app.inject({
      method: 'POST',
      url: '/v1/render-store',
      payload: body,
      headers: { 'content-type': 'application/json', ...authHeaders('POST', '/v1/render-store', body, 'rs-nonce-2') },
    })
    expect(second.statusCode).toBe(200)
    expect(second.json().cacheHit).toBe(true)
    expect(renderCount).toBe(1)

    const pub = await app.inject({ method: 'GET', url: firstJson.publicPath })
    expect(pub.statusCode).toBe(200)
    expect(pub.headers['content-type']).toBe('image/webp')
    expect(pub.headers['cache-control']).toMatch(/^public, max-age=/)

    const removed = await cache.cleanupExpired(Date.now() + 120_000)
    expect(removed).toBe(1)
    const afterCleanup = await app.inject({ method: 'GET', url: firstJson.publicPath })
    expect(afterCleanup.statusCode).toBe(404)

    await app.close()
    await store.close()
  })
})
