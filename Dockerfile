FROM node:24-bookworm-slim AS builder

WORKDIR /app
RUN corepack enable && corepack prepare pnpm@12.9.1 --activate

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.json ./
RUN pnpm install --frozen-lockfile

COPY src ./src
RUN pnpm run build

FROM node:24-bookworm-slim AS runtime

WORKDIR /app
RUN corepack enable && corepack prepare pnpm@12.9.1 --activate \
    && apt-get update \
    && apt-get install -y --no-install-recommends fontconfig fonts-noto-cjk fonts-noto-color-emoji ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && fc-cache -fv

ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
RUN pnpm install --prod --frozen-lockfile \
    && pnpm exec playwright install --with-deps chromium \
    && chmod -R 755 /ms-playwright

COPY --from=builder /app/dist ./dist

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8787 \
    MAX_CONCURRENCY=4 \
    MAX_QUEUE_SIZE=32

USER node
EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8787) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "dist/index.js"]
