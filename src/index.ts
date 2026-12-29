import { ArtifactCacheManager } from './cache.js'
import { loadConfig } from './config.js'
import { SignatureRendererPool } from './renderer.js'
import { createServer } from './server.js'
import { createMetadataStore } from './store.js'

async function main(): Promise<void> {
  const config = loadConfig()
  const store = createMetadataStore(config)
  const pool = new SignatureRendererPool(config)
  const cacheManager = new ArtifactCacheManager(
    config.cacheDir,
    store,
    pool,
    config.maxTtlSeconds,
    config.cleanupIntervalMs,
  )
  cacheManager.startCleanupTimer()

  const server = createServer(config, pool, cacheManager)

  const shutdown = async (signal: string) => {
    server.log.info({ signal }, 'Shutting down signature renderer')
    cacheManager.stopCleanupTimer()
    await server.close().catch(() => undefined)
    await pool.close().catch(() => undefined)
    await store.close().catch(() => undefined)
    process.exit(0)
  }

  process.on('SIGINT', () => void shutdown('SIGINT'))
  process.on('SIGTERM', () => void shutdown('SIGTERM'))

  await server.listen({ host: config.host, port: config.port })
}

main().catch((err) => {
  console.error('Failed to start Sparkle3-SignatureRender:', err)
  process.exit(1)
})
