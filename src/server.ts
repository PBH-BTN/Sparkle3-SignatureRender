import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify'
import { z } from 'zod'
import {
  HEADER_NONCE,
  HEADER_SIGNATURE,
  HEADER_TIMESTAMP,
  NonceStore,
  verifyRequestAuth,
} from './auth.js'
import type { AppConfig } from './config.js'
import {
  RendererOverloadedError,
  RendererTimeoutError,
  type RenderRequest,
  type RendererStatus,
} from './renderer.js'

export interface RendererLike {
  render(req: RenderRequest): Promise<Buffer>
  status(): RendererStatus
  close(): Promise<void>
}

export const SERVICE_VERSION = '1.0.0'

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
    format: z.enum(['png', 'webp']).default('webp'),
    payload: z.record(z.string(), z.unknown()).default({}),
  })
}

export function createServer(config: AppConfig, renderer: RendererLike): FastifyInstance {
  const app = Fastify({
    logger: { level: process.env.LOG_LEVEL || 'info' },
    trustProxy: config.trustProxy,
    bodyLimit: config.maxBodyBytes,
  })

  const nonceStore = new NonceStore(config.nonceTtlMs)
  const renderSchema = buildRenderSchema(config)

  // Preserve exact raw body buffer for HMAC-SHA256 verification.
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

  app.get('/health', async () => ({ status: 'ok' }))

  app.get('/v1/status', { preHandler: requireAuth }, async () => ({
    status: 'ok',
    version: SERVICE_VERSION,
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
      const buffer = await renderer.render(parsed.data)
      const contentType = parsed.data.format === 'png' ? 'image/png' : 'image/webp'
      return reply
        .code(200)
        .header('Content-Type', contentType)
        .header('Cache-Control', 'no-store')
        .send(buffer)
    } catch (err) {
      if (err instanceof RendererOverloadedError) {
        return reply
          .code(503)
          .header('Retry-After', '1')
          .send({ success: false, message: 'Renderer overloaded' })
      }
      if (err instanceof RendererTimeoutError) {
        return reply.code(504).send({ success: false, message: 'Render timed out' })
      }
      request.log.error({ err }, 'Signature render failed')
      return reply.code(500).send({ success: false, message: 'Render failed' })
    }
  })

  return app
}
