# Sparkle3-SignatureRender

Standalone, high-concurrency HTML/CSS/JS **WebP** renderer service for [Sparkle 3](https://github.com/PBH-BTN/Sparkle).

Deploy one or more instances and register them in **Sparkle 3 Admin → Applications → External Renderers**.

## Delivery Modes

1. **Proxy mode (`PROXY`)**: Sparkle 3 calls `POST /v1/render`, receives compressed WebP bytes, caches them under `data/usersignatures`, and serves visitors.
2. **Direct redirect mode (`DIRECT_REDIRECT`)**: Sparkle 3 calls `POST /v1/render-store` with `cacheKey` + `ttlSeconds`. This service stores the WebP file on local disk (`CACHE_DIR`) and tracks metadata/TTL in either **SQLite (WAL mode)** or **Redis** (`METADATA_STORE=sqlite|redis`), returning a public URL (`/public/<id>.webp`). Sparkle 3 redirects visitors (`302`) directly to this service to save main-site bandwidth.

## Security Model

- All `/v1/*` endpoints require HMAC-SHA256 (`X-Sparkle-Timestamp`, `X-Sparkle-Nonce`, `X-Sparkle-Signature`) with replay protection and optional `ALLOWED_IPS` CIDR allowlist.
- `GET /public/:filename` is read-only and serves only valid, unexpired 32-hex artifact files.
- Playwright route & CSP sandbox blocks all `http://`, `https://`, `ws://`, `wss://`, and `file://` requests.

## Metadata Store Options

- `METADATA_STORE=sqlite` (default): Uses Node 24 built-in `node:sqlite` (`WAL`, `synchronous=NORMAL`, `busy_timeout=5000`) at `SQLITE_PATH`.
- `METADATA_STORE=redis`: Connects to `REDIS_URL` with prefix `REDIS_PREFIX` and expires keys with millisecond TTL.
- Expired files and metadata entries are periodically purged every `CLEANUP_INTERVAL_MS`.

## Endpoints

- `GET /health` — unauthenticated liveness check.
- `GET /v1/status` — authenticated pool & cache telemetry.
- `POST /v1/render` — authenticated render returning binary `image/webp` (or `image/png`).
- `POST /v1/render-store` — authenticated render & persist returning `{ artifactId, publicPath, publicUrl, contentType, sizeBytes, expiresAtEpochMs, cacheHit }`.
- `GET /public/:filename` — public cached WebP/PNG delivery with `ETag` and `Cache-Control`.

## Environment Variables

See `.env.example` for all supported options.

## CI & GHCR Publishing

`.github/workflows/ci-ghcr.yml` runs on pushes to `main`/`master`, `v*` tags, pull requests, and manual dispatches:

- Runs `typecheck`, `test`, and `build` on Node.js 24 + pnpm 12.9.1.
- Uploads compiled build artifacts (`dist/`, `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `.env.example`, `Dockerfile`) as a workflow artifact on non-PR runs.
- Builds multi-arch (`linux/amd64`, `linux/arm64`) Docker images and pushes to `ghcr.io/<owner>/<repo>` on non-PR runs (PRs run a `linux/amd64` build check only without pushing or uploading artifacts).
