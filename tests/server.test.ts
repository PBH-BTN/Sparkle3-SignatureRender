import { describe, expect, it } from 'vitest'
import { HEADER_NONCE, HEADER_SIGNATURE, HEADER_TIMESTAMP, signRequest } from '../src/auth.js'
import { loadConfig } from '../src/config.js'
import { RendererOverloadedError, RendererTimeoutError, safeJsonForScript } from '../src/renderer.js'
import { createServer, type RendererLike } from '../src/server.js'

const SECRET = 'test-render-secret-123456789'

function testConfig() {
  return loadConfig({
    RENDER_SECRET: SECRET,
    MAX_CONCURRENCY: '2',
    MAX_QUEUE_SIZE: '4',
  })
}

function fakeRenderer(overrides: Partial<RendererLike> = {}): RendererLike {
  return {
    async render() {
      return {
        buffer: Buffer.from('RIFF\x00\x00\x00\x00WEBP'),
        contentType: 'image/webp',
      }
    },
    status() {
      return {
        browserConnected: true,
        activeRenders: 0,
        idleWorkers: 1,
        maxConcurrency: 2,
        queueDepth: 0,
        maxQueueSize: 4,
        totalRendered: 1,
        totalFailed: 0,
        avgRenderMs: 42,
      }
    },
    async close() {},
    ...overrides,
  }
}

function authHeaders(method: string, path: string, body: Buffer, nonce: string) {
  const ts = String(Date.now())
  return {
    [HEADER_TIMESTAMP]: ts,
    [HEADER_NONCE]: nonce,
    [HEADER_SIGNATURE]: signRequest(SECRET, method, path, ts, nonce, body),
  }
}

describe('server', () => {
  it('allows unauthenticated /health and protects /v1/status', async () => {
    const app = createServer(testConfig(), fakeRenderer())

    const health = await app.inject({ method: 'GET', url: '/health' })
    expect(health.statusCode).toBe(200)

    const unauth = await app.inject({ method: 'GET', url: '/v1/status' })
    expect(unauth.statusCode).toBe(401)

    const ok = await app.inject({
      method: 'GET',
      url: '/v1/status',
      headers: authHeaders('GET', '/v1/status', Buffer.alloc(0), 'status-nonce-1'),
    })
    expect(ok.statusCode).toBe(200)
    expect(ok.json().maxConcurrency).toBe(2)
    expect(ok.json().defaultFormat).toBe('webp')

    await app.close()
  })

  it('renders webp by default on valid /v1/render request', async () => {
    const app = createServer(testConfig(), fakeRenderer())
    const body = Buffer.from(
      JSON.stringify({
        html: '<div>Hello</div>',
        css: 'div { color: white; }',
        js: 'window.__SIG_READY__();',
        width: 400,
        height: 120,
        scaleFactor: 1,
        payload: { a: 1 },
      }),
    )

    const res = await app.inject({
      method: 'POST',
      url: '/v1/render',
      payload: body,
      headers: {
        'content-type': 'application/json',
        ...authHeaders('POST', '/v1/render', body, 'render-nonce-1'),
      },
    })

    expect(res.statusCode).toBe(200)
    expect(res.headers['content-type']).toBe('image/webp')
    await app.close()
  })

  it('returns 503 with Retry-After when overloaded and 504 on timeout', async () => {
    const overloadedApp = createServer(
      testConfig(),
      fakeRenderer({
        async render() {
          throw new RendererOverloadedError()
        },
      }),
    )
    const body = Buffer.from(
      JSON.stringify({ html: '<div>X</div>', width: 200, height: 100 }),
    )
    const res503 = await overloadedApp.inject({
      method: 'POST',
      url: '/v1/render',
      payload: body,
      headers: {
        'content-type': 'application/json',
        ...authHeaders('POST', '/v1/render', body, 'overload-nonce-1'),
      },
    })
    expect(res503.statusCode).toBe(503)
    expect(res503.headers['retry-after']).toBe('1')
    await overloadedApp.close()

    const timeoutApp = createServer(
      testConfig(),
      fakeRenderer({
        async render() {
          throw new RendererTimeoutError()
        },
      }),
    )
    const res504 = await timeoutApp.inject({
      method: 'POST',
      url: '/v1/render',
      payload: body,
      headers: {
        'content-type': 'application/json',
        ...authHeaders('POST', '/v1/render', body, 'timeout-nonce-1'),
      },
    })
    expect(res504.statusCode).toBe(504)
    await timeoutApp.close()
  })

  it('escapes script-breaking characters in safeJsonForScript', () => {
    const escaped = safeJsonForScript({ x: '</script><img onerror=1>&' })
    expect(escaped).not.toContain('</script>')
    expect(escaped).toContain('\\u003c/script\\u003e')
    expect(escaped).toContain('\\u0026')
  })
})
