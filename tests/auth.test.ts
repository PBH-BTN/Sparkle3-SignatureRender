import { describe, expect, it } from 'vitest'
import { isIpAllowed, NonceStore, signRequest, verifyRequestAuth } from '../src/auth.js'

const SECRET = 'super-secret-render-key-123456'

describe('auth', () => {
  it('accepts a valid HMAC-SHA256 signed request', () => {
    const now = 1_700_000_000_000
    const body = Buffer.from(JSON.stringify({ hello: 'world' }))
    const nonce = 'nonce-12345678'
    const ts = String(now)
    const sig = signRequest(SECRET, 'POST', '/v1/render', ts, nonce, body)
    const store = new NonceStore(120_000)

    const ok = verifyRequestAuth({
      secret: SECRET,
      allowedIps: [],
      timestampSkewMs: 60_000,
      nonceStore: store,
      clientIp: '127.0.0.1',
      method: 'POST',
      path: '/v1/render',
      timestampHeader: ts,
      nonceHeader: nonce,
      signatureHeader: sig,
      rawBody: body,
      nowMs: now,
    })

    expect(ok).toBe(true)
  })

  it('rejects replayed nonce within TTL', () => {
    const now = 1_700_000_000_000
    const body = Buffer.alloc(0)
    const nonce = 'nonce-replay-001'
    const ts = String(now)
    const sig = signRequest(SECRET, 'GET', '/v1/status', ts, nonce, body)
    const store = new NonceStore(120_000)

    const base = {
      secret: SECRET,
      allowedIps: [],
      timestampSkewMs: 60_000,
      nonceStore: store,
      clientIp: '127.0.0.1',
      method: 'GET',
      path: '/v1/status',
      timestampHeader: ts,
      nonceHeader: nonce,
      signatureHeader: sig,
      rawBody: body,
      nowMs: now,
    }

    expect(verifyRequestAuth(base)).toBe(true)
    expect(verifyRequestAuth({ ...base, nowMs: now + 1000 })).toBe(false)
    expect(verifyRequestAuth({ ...base, nowMs: now + 121_000, timestampHeader: String(now + 121_000), signatureHeader: signRequest(SECRET, 'GET', '/v1/status', String(now + 121_000), nonce, body) })).toBe(true)
  })

  it('rejects expired timestamp and tampered body', () => {
    const now = 1_700_000_000_000
    const body = Buffer.from('{"a":1}')
    const nonce = 'nonce-expired-01'
    const oldTs = String(now - 120_000)
    const store = new NonceStore(120_000)

    expect(
      verifyRequestAuth({
        secret: SECRET,
        allowedIps: [],
        timestampSkewMs: 60_000,
        nonceStore: store,
        clientIp: '127.0.0.1',
        method: 'POST',
        path: '/v1/render',
        timestampHeader: oldTs,
        nonceHeader: nonce,
        signatureHeader: signRequest(SECRET, 'POST', '/v1/render', oldTs, nonce, body),
        rawBody: body,
        nowMs: now,
      }),
    ).toBe(false)

    const ts = String(now)
    expect(
      verifyRequestAuth({
        secret: SECRET,
        allowedIps: [],
        timestampSkewMs: 60_000,
        nonceStore: store,
        clientIp: '127.0.0.1',
        method: 'POST',
        path: '/v1/render',
        timestampHeader: ts,
        nonceHeader: nonce,
        signatureHeader: signRequest(SECRET, 'POST', '/v1/render', ts, nonce, body),
        rawBody: Buffer.from('{"a":2}'),
        nowMs: now,
      }),
    ).toBe(false)
  })

  it('supports IPv4/IPv6 exact and CIDR allowlists', () => {
    expect(isIpAllowed('10.0.1.5', [])).toBe(true)
    expect(isIpAllowed('10.0.1.5', ['10.0.1.0/24'])).toBe(true)
    expect(isIpAllowed('::ffff:10.0.1.5', ['10.0.1.0/24'])).toBe(true)
    expect(isIpAllowed('10.0.2.5', ['10.0.1.0/24'])).toBe(false)
    expect(isIpAllowed('2001:db8::1', ['2001:db8::/32'])).toBe(true)
    expect(isIpAllowed('2001:db9::1', ['2001:db8::/32'])).toBe(false)
  })
})
