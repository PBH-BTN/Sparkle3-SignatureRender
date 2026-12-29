import { chromium, type Browser, type BrowserContext, type CDPSession, type Page } from 'playwright'
import type { AppConfig } from './config.js'

export interface RenderRequest {
  html: string
  css: string
  js: string
  width: number
  height: number
  scaleFactor: number
  format: 'png' | 'webp'
  payload: Record<string, unknown>
}

export interface RendererStatus {
  browserConnected: boolean
  activeRenders: number
  idleWorkers: number
  maxConcurrency: number
  queueDepth: number
  maxQueueSize: number
  totalRendered: number
  totalFailed: number
  avgRenderMs: number
}

export class RendererOverloadedError extends Error {
  constructor(message = 'Renderer queue saturated') {
    super(message)
    this.name = 'RendererOverloadedError'
  }
}

export class RendererTimeoutError extends Error {
  constructor(message = 'Render timed out') {
    super(message)
    this.name = 'RendererTimeoutError'
  }
}

interface WorkerSlot {
  context: BrowserContext
  page: Page
  cdp: CDPSession
  scaleFactor: number
  width: number
  height: number
  uses: number
}

interface QueueWaiter {
  resolve: () => void
  reject: (err: Error) => void
  timer: NodeJS.Timeout
}

export function safeJsonForScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
}

export function buildHtmlDocument(req: RenderRequest): string {
  const safePayload = safeJsonForScript(req.payload ?? {})
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=${req.width}, height=${req.height}, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; font-src data:;">
<style>
  html, body {
    margin: 0;
    padding: 0;
    width: ${req.width}px;
    height: ${req.height}px;
    overflow: hidden;
    background: transparent;
  }
  * { box-sizing: border-box; }
${req.css}
</style>
</head>
<body>
${req.html}
<script>
window.__SPARKLE_SIG__ = ${safePayload};
window.__SIG_READY_FLAG__ = false;
window.__SIG_READY__ = function() { window.__SIG_READY_FLAG__ = true; };
</script>
<script>
try {
${req.js}
} catch (err) {
  window.__SIG_READY_FLAG__ = true;
}
</script>
</body>
</html>`
}

const CHROMIUM_ARGS = [
  '--disable-gpu',
  '--disable-dev-shm-usage',
  '--no-first-run',
  '--disable-extensions',
  '--disable-background-networking',
  '--disable-default-apps',
  '--disable-sync',
  '--mute-audio',
  '--disable-renderer-backgrounding',
  '--disable-background-timer-throttling',
  '--disable-breakpad',
  '--disable-component-update',
]

export class SignatureRendererPool {
  private browser: Browser | null = null
  private browserLaunchPromise: Promise<Browser> | null = null
  private readonly idleWorkers: WorkerSlot[] = []
  private readonly waitQueue: QueueWaiter[] = []
  private activeRenders = 0
  private closed = false
  private totalRendered = 0
  private totalFailed = 0
  private avgRenderMs = 0

  constructor(private readonly config: AppConfig) {}

  status(): RendererStatus {
    return {
      browserConnected: this.browser?.isConnected() ?? false,
      activeRenders: this.activeRenders,
      idleWorkers: this.idleWorkers.length,
      maxConcurrency: this.config.maxConcurrency,
      queueDepth: this.waitQueue.length,
      maxQueueSize: this.config.maxQueueSize,
      totalRendered: this.totalRendered,
      totalFailed: this.totalFailed,
      avgRenderMs: Math.round(this.avgRenderMs * 100) / 100,
    }
  }

  async render(req: RenderRequest): Promise<Buffer> {
    if (this.closed) {
      throw new RendererOverloadedError('Renderer pool is shutting down')
    }

    await this.acquireSlot()
    const startedAt = Date.now()
    let worker: WorkerSlot | null = null
    let recycle = false
    try {
      worker = await this.checkoutWorker(req)
      const buffer = await this.executeInWorker(worker, req)
      const durationMs = Date.now() - startedAt
      this.totalRendered += 1
      this.avgRenderMs = this.totalRendered === 1
        ? durationMs
        : this.avgRenderMs * 0.85 + durationMs * 0.15

      worker.uses += 1
      if (worker.uses >= this.config.workerMaxUses) {
        recycle = true
      }
      return buffer
    } catch (error) {
      this.totalFailed += 1
      recycle = true
      if (error instanceof Error && /timeout/i.test(error.message)) {
        throw new RendererTimeoutError('Render operation timed out')
      }
      throw error
    } finally {
      if (worker) {
        if (recycle || this.closed) {
          await this.disposeWorker(worker)
        } else {
          await this.resetAndReturnWorker(worker)
        }
      }
      this.releaseSlot()
    }
  }

  async close(): Promise<void> {
    this.closed = true
    while (this.waitQueue.length > 0) {
      const waiter = this.waitQueue.shift()
      if (waiter) {
        clearTimeout(waiter.timer)
        waiter.reject(new RendererOverloadedError('Renderer pool is shutting down'))
      }
    }
    const workers = this.idleWorkers.splice(0, this.idleWorkers.length)
    await Promise.allSettled(workers.map((w) => this.disposeWorker(w)))
    const browser = this.browser
    this.browser = null
    if (browser) {
      await browser.close().catch(() => undefined)
    }
  }

  private acquireSlot(): Promise<void> {
    if (this.activeRenders < this.config.maxConcurrency) {
      this.activeRenders += 1
      return Promise.resolve()
    }
    if (this.waitQueue.length >= this.config.maxQueueSize) {
      throw new RendererOverloadedError('Renderer queue is full')
    }
    return new Promise<void>((resolve, reject) => {
      const waiter: QueueWaiter = {
        resolve: () => {
          clearTimeout(waiter.timer)
          resolve()
        },
        reject: (err) => {
          clearTimeout(waiter.timer)
          reject(err)
        },
        timer: setTimeout(() => {
          const idx = this.waitQueue.indexOf(waiter)
          if (idx >= 0) this.waitQueue.splice(idx, 1)
          reject(new RendererOverloadedError('Renderer queue wait timed out'))
        }, this.config.queueTimeoutMs),
      }
      this.waitQueue.push(waiter)
    })
  }

  private releaseSlot(): void {
    const next = this.waitQueue.shift()
    if (next && !this.closed) {
      next.resolve()
      return
    }
    this.activeRenders = Math.max(0, this.activeRenders - 1)
  }

  private async ensureBrowser(): Promise<Browser> {
    if (this.browser && this.browser.isConnected()) {
      return this.browser
    }
    if (this.browserLaunchPromise) {
      return this.browserLaunchPromise
    }
    this.browserLaunchPromise = chromium
      .launch({
        headless: true,
        executablePath: this.config.chromiumExecutablePath,
        args: CHROMIUM_ARGS,
      })
      .then((instance) => {
        instance.on('disconnected', () => {
          if (this.browser === instance) {
            this.browser = null
            const stale = this.idleWorkers.splice(0, this.idleWorkers.length)
            for (const worker of stale) {
              void this.disposeWorker(worker)
            }
          }
        })
        this.browser = instance
        return instance
      })
      .finally(() => {
        this.browserLaunchPromise = null
      })
    return this.browserLaunchPromise
  }

  private async checkoutWorker(req: RenderRequest): Promise<WorkerSlot> {
    // Prefer an idle worker whose deviceScaleFactor matches to avoid recreating the context.
    const matchIdx = this.idleWorkers.findIndex(
      (w) => w.scaleFactor === req.scaleFactor && !w.page.isClosed(),
    )
    if (matchIdx >= 0) {
      const [worker] = this.idleWorkers.splice(matchIdx, 1)
      if (worker.width !== req.width || worker.height !== req.height) {
        await worker.page.setViewportSize({ width: req.width, height: req.height })
        worker.width = req.width
        worker.height = req.height
      }
      return worker
    }

    // If pool has a mismatched idle worker and we would exceed concurrency, recycle it.
    if (this.idleWorkers.length > 0 && this.idleWorkers.length + this.activeRenders > this.config.maxConcurrency) {
      const evicted = this.idleWorkers.shift()
      if (evicted) await this.disposeWorker(evicted)
    }

    const browser = await this.ensureBrowser()
    const context = await browser.newContext({
      viewport: { width: req.width, height: req.height },
      deviceScaleFactor: req.scaleFactor,
      javaScriptEnabled: true,
      bypassCSP: false,
      acceptDownloads: false,
      serviceWorkers: 'block',
    })
    await context.route('**/*', async (route) => {
      const url = route.request().url().toLowerCase()
      if (url.startsWith('data:') || url === 'about:blank') {
        await route.continue()
        return
      }
      await route.abort('blockedbyclient')
    })
    const page = await context.newPage()
    page.setDefaultTimeout(this.config.renderTimeoutMs)
    const cdp = await context.newCDPSession(page)
    await cdp.send('Emulation.setDefaultBackgroundColorOverride', {
      color: { r: 0, g: 0, b: 0, a: 0 },
    })
    return {
      context,
      page,
      cdp,
      scaleFactor: req.scaleFactor,
      width: req.width,
      height: req.height,
      uses: 0,
    }
  }

  private async executeInWorker(worker: WorkerSlot, req: RenderRequest): Promise<Buffer> {
    const doc = buildHtmlDocument(req)
    await worker.page.setContent(doc, {
      waitUntil: 'domcontentloaded',
      timeout: this.config.renderTimeoutMs,
    })

    // Wait for template's __SIG_READY__() hook (short fallback) and web/inline fonts.
    await worker.page
      .waitForFunction('window.__SIG_READY_FLAG__ === true', undefined, {
        timeout: Math.min(this.config.readyWaitMs, this.config.renderTimeoutMs),
      })
      .catch(() => undefined)

    await worker.page
      .evaluate(async () => {
        if (document.fonts && typeof document.fonts.ready?.then === 'function') {
          await document.fonts.ready
        }
      })
      .catch(() => undefined)

    const clip = {
      x: 0,
      y: 0,
      width: req.width,
      height: req.height,
      scale: req.scaleFactor,
    }
    const captureParams =
      req.format === 'png'
        ? { format: 'png' as const, clip }
        : { format: 'webp' as const, quality: this.config.webpQuality, clip }

    const result = await worker.cdp.send('Page.captureScreenshot', captureParams)
    return Buffer.from(result.data, 'base64')
  }

  private async resetAndReturnWorker(worker: WorkerSlot): Promise<void> {
    try {
      if (worker.page.isClosed()) {
        await this.disposeWorker(worker)
        return
      }
      await worker.page.goto('about:blank', { waitUntil: 'commit', timeout: 2000 })
      this.idleWorkers.push(worker)
    } catch {
      await this.disposeWorker(worker)
    }
  }

  private async disposeWorker(worker: WorkerSlot): Promise<void> {
    await worker.context.close().catch(() => undefined)
  }
}
