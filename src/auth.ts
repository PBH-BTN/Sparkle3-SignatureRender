import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { isIP } from 'node:net'

export const HEADER_TIMESTAMP = 'x-sparkle-timestamp'
export const HEADER_NONCE = 'x-sparkle-nonce'
export const HEADER_SIGNATURE = 'x-sparkle-signature'

const HEX_64 = /^[0-9a-f]{64}$/
const NONCE_MAX_ENTRIES = 100_000

export function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex')
}

export function buildCanonicalString(
  method: string,
  path: string,
  timestamp: string,
  nonce: string,
  rawBody: Buffer,
): string {
  return `${method.toUpperCase()}\n${path}\n${timestamp}\n${nonce}\n${sha256Hex(rawBody)}`
}

export function signRequest(
  secret: string,
  method: string,
  path: string,
  timestamp: string,
  nonce: string,
  rawBody: Buffer,
): string {
  const canonical = buildCanonicalString(method, path, timestamp, nonce, rawBody)
  return createHmac('sha256', secret).update(canonical).digest('hex')
}

export class NonceStore {
  private readonly seen = new Map<string, number>()
  private lastPruneAt = 0

  constructor(private readonly ttlMs: number, private readonly maxEntries = NONCE_MAX_ENTRIES) {}

  checkAndRecord(nonce: string, nowMs: number): boolean {
    if (nowMs - this.lastPruneAt >= Math.min(this.ttlMs, 10_000)) {
      this.prune(nowMs)
    }
    const existing = this.seen.get(nonce)
    if (existing !== undefined && existing > nowMs) {
      return false
    }
    if (this.seen.size >= this.maxEntries) {
      this.prune(nowMs)
      if (this.seen.size >= this.maxEntries) {
        const oldestKey = this.seen.keys().next().value
        if (oldestKey !== undefined) {
          this.seen.delete(oldestKey)
        }
      }
    }
    this.seen.set(nonce, nowMs + this.ttlMs)
    return true
  }

  private prune(nowMs: number): void {
    this.lastPruneAt = nowMs
    for (const [key, expiresAt] of this.seen) {
      if (expiresAt <= nowMs) {
        this.seen.delete(key)
      }
    }
  }
}

function normalizeIp(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.startsWith('::ffff:')) {
    const mapped = trimmed.slice(7)
    if (isIP(mapped) === 4) return mapped
  }
  return trimmed
}

function ipv4ToBigInt(ip: string): bigint {
  return ip.split('.').reduce((acc, part) => (acc << 8n) + BigInt(Number.parseInt(part, 10)), 0n)
}

function expandIpv6(ip: string): string[] {
  const parts = ip.split('::')
  if (parts.length > 2) return []
  const left = parts[0] ? parts[0].split(':') : []
  const right = parts[1] ? parts[1].split(':') : []
  const missing = 8 - left.length - right.length
  if (missing < 0) return []
  return [...left, ...Array.from({ length: missing }, () => '0'), ...right]
}

function ipv6ToBigInt(ip: string): bigint | null {
  const groups = expandIpv6(ip)
  if (groups.length !== 8) return null
  let value = 0n
  for (const g of groups) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null
    value = (value << 16n) + BigInt(Number.parseInt(g, 16))
  }
  return value
}

export function isIpAllowed(clientIp: string, allowlist: string[]): boolean {
  if (allowlist.length === 0) return true
  const ip = normalizeIp(clientIp)
  const ipVersion = isIP(ip)
  if (ipVersion === 0) return false

  for (const entry of allowlist) {
    const slash = entry.indexOf('/')
    if (slash === -1) {
      if (normalizeIp(entry) === ip) return true
      continue
    }
    const networkRaw = normalizeIp(entry.slice(0, slash))
    const prefixRaw = entry.slice(slash + 1)
    if (!/^\d+$/.test(prefixRaw)) continue
    const prefix = Number.parseInt(prefixRaw, 10)
    const netVersion = isIP(networkRaw)
    if (netVersion !== ipVersion) continue

    if (ipVersion === 4 && prefix >= 0 && prefix <= 32) {
      const mask = prefix === 0 ? 0n : ((1n << BigInt(prefix)) - 1n) << BigInt(32 - prefix)
      if ((ipv4ToBigInt(ip) & mask) === (ipv4ToBigInt(networkRaw) & mask)) return true
    } else if (ipVersion === 6 && prefix >= 0 && prefix <= 128) {
      const a = ipv6ToBigInt(ip)
      const b = ipv6ToBigInt(networkRaw)
      if (a === null || b === null) continue
      const mask = prefix === 0 ? 0n : ((1n << BigInt(prefix)) - 1n) << BigInt(128 - prefix)
      if ((a & mask) === (b & mask)) return true
    }
  }
  return false
}

export interface VerifyOptions {
  secret: string
  allowedIps: string[]
  timestampSkewMs: number
  nonceStore: NonceStore
  clientIp: string
  method: string
  path: string
  timestampHeader: string | undefined
  nonceHeader: string | undefined
  signatureHeader: string | undefined
  rawBody: Buffer
  nowMs?: number
}

export function verifyRequestAuth(opts: VerifyOptions): boolean {
  if (!isIpAllowed(opts.clientIp, opts.allowedIps)) return false

  const timestamp = opts.timestampHeader?.trim()
  const nonce = opts.nonceHeader?.trim()
  const signature = opts.signatureHeader?.trim().toLowerCase()
  if (!timestamp || !nonce || !signature) return false
  if (!/^\d+$/.test(timestamp)) return false
  if (nonce.length < 8 || nonce.length > 128) return false
  if (!HEX_64.test(signature)) return false

  const nowMs = opts.nowMs ?? Date.now()
  const tsMs = Number.parseInt(timestamp, 10)
  if (!Number.isSafeInteger(tsMs) || Math.abs(nowMs - tsMs) > opts.timestampSkewMs) {
    return false
  }

  const expected = signRequest(opts.secret, opts.method, opts.path, timestamp, nonce, opts.rawBody)
  const expectedBuf = Buffer.from(expected, 'hex')
  const actualBuf = Buffer.from(signature, 'hex')
  if (expectedBuf.length !== actualBuf.length || !timingSafeEqual(expectedBuf, actualBuf)) {
    return false
  }

  return opts.nonceStore.checkAndRecord(nonce, nowMs)
}
