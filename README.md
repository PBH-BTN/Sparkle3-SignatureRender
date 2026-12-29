# Sparkle3-SignatureRender

Standalone, high-concurrency HTML/CSS/JS signature card renderer service for [Sparkle 3](https://github.com/PBH-BTN/Sparkle).

Deploy one or more instances on separate hosts and register them in **Sparkle 3 Admin → Content → Signature Cards → Renderer Cluster**. Sparkle 3 distributes requests across enabled nodes using success-rate-weighted smooth round-robin with automatic failover.

## Security Model

Every `/v1/*` request requires HMAC-SHA256 authentication with replay protection:

- `X-Sparkle-Timestamp`: Unix epoch milliseconds (must be within `±TIMESTAMP_SKEW_MS`, default 60s).
- `X-Sparkle-Nonce`: Unique random string per request (rejected if reused within `NONCE_TTL_MS`, default 120s).
- `X-Sparkle-Signature`: Lowercase hex `HMAC-SHA256(RENDER_SECRET, canonical)` where:
  ```
  canonical = METHOD + "\n" + PATH + "\n" + TIMESTAMP + "\n" + NONCE + "\n" + SHA256_HEX(rawBody)
  ```
- Optional `ALLOWED_IPS` supports exact IPs and IPv4/IPv6 CIDRs.
- Rendering runs inside a strict Playwright route sandbox that aborts all `http://`, `https://`, `ws://`, `wss://`, and `file://` requests. Only `data:` URIs and `about:blank` are permitted.

## Concurrency Design

- Single lazily-started Chromium browser instance with auto-relaunch on disconnect.
- Pre-warmed pool of up to `MAX_CONCURRENCY` reusable `RenderWorker` contexts/pages.
- Reuses pages when `scaleFactor` matches, resets to `about:blank` between renders, and recycles contexts after `WORKER_MAX_USES` renders or on any error/timeout.
- Bounded wait queue (`MAX_QUEUE_SIZE`, `QUEUE_TIMEOUT_MS`); fails fast with HTTP `503` and `Retry-After: 1` when saturated so Sparkle 3 can immediately fail over to another node.

## Endpoints

- `GET /health` — unauthenticated liveness check (`{ "status": "ok" }`).
- `GET /v1/status` — authenticated pool telemetry & version.
- `POST /v1/render` — authenticated HTML/CSS/JS render returning native `image/webp` by default (configurable `WEBP_QUALITY`, default `82`) or `image/png` when requested.

## Run Locally

```bash
pnpm install
pnpm exec playwright install chromium
cp .env.example .env
# Edit RENDER_SECRET in .env
pnpm build
pnpm start
```

## Run with Docker

```bash
docker build -t sparkle3-signature-render .
docker run -d --name signature-render \
  -p 8787:8787 \
  -e RENDER_SECRET="replace-with-a-32-char-random-secret" \
  -e MAX_CONCURRENCY=4 \
  -e MAX_QUEUE_SIZE=32 \
  --ipc=host \
  --restart unless-stopped \
  sparkle3-signature-render
```

## Environment Variables

See `.env.example` for all supported variables and defaults.
