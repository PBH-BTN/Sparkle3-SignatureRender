import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import {
  HEADER_NONCE,
  HEADER_SIGNATURE,
  HEADER_TIMESTAMP,
  NonceStore,
  verifyRequestAuth,
} from './auth.js'
import type { ArtifactCacheManager } from './cache.js'
import type { AppConfig } from './config.js'
import {
  RendererOverloadedError,
  RendererTimeoutError,
  type RenderOutput,
  type RenderRequest,
  type RendererStatus,
} from './renderer.js'

export interface RendererLike {
  render(req: RenderRequest): Promise<RenderOutput>
  status(): RendererStatus
  close(): Promise<void>
}

export const SERVICE_VERSION = '1.1.0'

declare module 'fastify' {
  interface FastifyRequest {
    rawBody?: Buffer
  }
}

export function buildRenderSchema(config: AppConfig) {
  return z.object({
    html: z.string().min(1).max(200_000),
    css: z.string().max(200_000).default(''),
    js: z.string().max(200_000).default(''),
    width: z.number().int().min(16).max(config.maxWidth),
    height: z.number().int().min(16).max(config.maxHeight),
    scaleFactor: z.number().min(0.5).max(3).default(1),
    format: z.enum(['webp', 'png']).default(config.defaultFormat),
    payload: z.record(z.string(), z.unknown()).default({}),
    cacheKey: z.string().min(1).max(256).optional(),
    ttlSeconds: z.number().int().min(10).max(config.maxTtlSeconds).optional(),
  })
}

export function buildRenderStoreSchema(config: AppConfig) {
  return buildRenderSchema(config).extend({
    cacheKey: z.string().min(1).max(256),
    ttlSeconds: z.number().int().min(10).max(config.maxTtlSeconds).default(3600),
  })
}

export function createServer(
  config: AppConfig,
  renderer: RendererLike,
  cacheManager?: ArtifactCacheManager,
): FastifyInstance {
  const app = Fastify({
    logger: { level: process.env.LOG_LEVEL || 'info' },
    trustProxy: config.trustProxy,
    bodyLimit: config.maxBodyBytes,
  })

  const nonceStore = new NonceStore(config.nonceTtlMs)
  const renderSchema = buildRenderSchema(config)
  const renderStoreSchema = buildRenderStoreSchema(config)

  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, body, done) => {
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(body)
    req.rawBody = buf
    if (buf.length === 0) {
      done(null, {})
      return
    }
    try {
      done(null, JSON.parse(buf.toString('utf8')))
    } catch (err) {
      done(err as Error, undefined)
    }
  })

  async function requireAuth(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    const path = request.url.split('?')[0] ?? request.url
    const rawBody = request.rawBody ?? Buffer.alloc(0)
    const ok = verifyRequestAuth({
      secret: config.renderSecret,
      allowedIps: config.allowedIps,
      timestampSkewMs: config.timestampSkewMs,
      nonceStore,
      clientIp: request.ip,
      method: request.method,
      path,
      timestampHeader: request.headers[HEADER_TIMESTAMP] as string | undefined,
      nonceHeader: request.headers[HEADER_NONCE] as string | undefined,
      signatureHeader: request.headers[HEADER_SIGNATURE] as string | undefined,
      rawBody,
    })
    if (!ok) {
      await reply.code(401).send({ success: false, message: 'Unauthorized' })
    }
  }

  function handleRenderError(request: FastifyRequest, reply: FastifyReply, err: unknown) {
    if (err instanceof RendererOverloadedError) {
      return reply
        .code(503)
        .header('Retry-After', '1')
        .send({ success: false, message: 'Renderer overloaded' })
    }
    if (err instanceof RendererTimeoutError) {
      return reply.code(504).send({ success: false, message: 'Render timed out' })
    }
    request.log.error({ err }, 'Render failed')
    return reply.code(500).send({ success: false, message: 'Render failed' })
  }

  app.get('/health', async () => ({ status: 'ok' }))

  app.get('/v1/status', { preHandler: requireAuth }, async () => ({
    status: 'ok',
    version: SERVICE_VERSION,
    metadataStore: config.metadataStore,
    defaultFormat: config.defaultFormat,
    publicBaseUrl: config.publicBaseUrl,
    cachedArtifacts: cacheManager ? await cacheManager.cachedCount() : 0,
    ...renderer.status(),
  }))

  app.post('/v1/render', { preHandler: requireAuth }, async (request, reply) => {
    const parsed = renderSchema.safeParse(request.body)
    if (!parsed.success) {
      return reply.code(400).send({
        success: false,
        message: 'Invalid render request',
        issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      })
    }

    try {
      const { cacheKey, ttlSeconds, ...renderReq } = parsed.data
      if (cacheManager && cacheKey && ttlSeconds) {
        const result = await cacheManager.renderOrGet(renderReq, cacheKey, ttlSeconds)
        return reply
          .code(200)
          .header('Content-Type', result.meta.contentType)
          .header('X-Cache', result.cacheHit ? 'HIT' : 'MISS')
          .header('Cache-Control', 'no-store')
          .send(result.buffer)
      }
      const output = await renderer.render(renderReq)
      return reply
        .code(200)
        .header('Content-Type', output.contentType)
        .header('Cache-Control', 'no-store')
        .send(output.buffer)
    } catch (err) {
      return handleRenderError(request, reply, err)
    }
  })

  app.post('/v1/render-store', { preHandler: requireAuth }, async (request, reply) => {
    if (!cacheManager) {
      return reply.code(501).send({ success: false, message: 'Cache store is not enabled' })
    }
    const parsed = renderStoreSchema.safeParse(request.body)
    if (!parsed.success) {
      return reply.code(400).send({
        success: false,
        message: 'Invalid render-store request',
        issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      })
    }

    try {
      const { cacheKey, ttlSeconds, ...renderReq } = parsed.data
      const result = await cacheManager.renderOrGet(renderReq, cacheKey, ttlSeconds)
      const ext = result.meta.contentType === 'image/webp' ? 'webp' : 'png'
      const publicPath = `/public/${result.meta.artifactId}.${ext}`
      const publicUrl = config.publicBaseUrl ? `${config.publicBaseUrl}${publicPath}` : publicPath
      return reply.code(200).send({
        artifactId: result.meta.artifactId,
        publicPath,
        publicUrl,
        contentType: result.meta.contentType,
        sizeBytes: result.meta.sizeBytes,
        expiresAtEpochMs: result.meta.expiresAtMs,
        cacheHit: result.cacheHit,
      })
    } catch (err) {
      return handleRenderError(request, reply, err)
    }
  })

  app.get('/public/:filename', async (request, reply) => {
    if (!cacheManager) {
      return reply.code(404).send({ success: false, message: 'Not found' })
    }
    const { filename } = request.params as { filename: string }
    const match = /^([a-f0-9]{32})\.(webp|png)$/.exec(filename)
    if (!match) {
      return reply.code(404).send({ success: false, message: 'Not found' })
    }
    const artifact = await cacheManager.readPublicArtifact(match[1])
    if (!artifact) {
      return reply.code(404).send({ success: false, message: 'Not found' })
    }
    const etag = `"${createHash('sha256').update(artifact.buffer).digest('hex').slice(0, 16)}"`
    if (request.headers['if-none-match'] === etag) {
      return reply.code(304).header('ETag', etag).send()
    }
    const maxAge = Math.max(0, Math.floor((artifact.meta.expiresAtMs - Date.now()) / 1000))
    return reply
      .code(200)
      .header('Content-Type', artifact.meta.contentType)
      .header('ETag', etag)
      .header('Cache-Control', `public, max-age=${maxAge}`)
      .send(artifact.buffer)
  })

  return app
}
