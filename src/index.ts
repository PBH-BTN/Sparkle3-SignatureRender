import { loadConfig } from './config.js'
import { SignatureRendererPool } from './renderer.js'
import { createServer } from './server.js'

async function main(): Promise<void> {
  const config = loadConfig()
  const pool = new SignatureRendererPool(config)
  const server = createServer(config, pool)

  const shutdown = async (signal: string) => {
    server.log.info({ signal }, 'Shutting down signature renderer')
    await server.close().catch(() => undefined)
    await pool.close().catch(() => undefined)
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
