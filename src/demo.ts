import { spawn, type ChildProcess } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import type { FastifyInstance } from 'fastify'
import { fail } from './orders.ts'

const simulator = fileURLToPath(new URL('../simulate.mjs', import.meta.url))
const page = new URL('../demo.html', import.meta.url)

export function registerDemoPage(app: FastifyInstance, enableEval: boolean, publicOrigin?: string) {
  let active: ChildProcess | undefined
  const recentStarts: number[] = []
  app.addHook('preClose', async () => { active?.kill() })
  app.get('/demo', { schema: { hide: true } }, async (_request, reply) => {
    return reply
      .header('Cache-Control', 'no-store')
      .header('Content-Security-Policy', "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'")
      .type('text/html')
      .send(await readFile(page, 'utf8'))
  })

  app.post('/demo/run', { schema: { hide: true }, bodyLimit: 1024 }, (request, reply) => {
    const address = app.server.address()
    if (!address || typeof address === 'string') fail(503, 'Demo server unavailable')
    const localOrigin = 'http://127.0.0.1:' + address.port
    const allowed = new URL(publicOrigin ?? localOrigin)
    if (request.headers.origin !== allowed.origin || request.headers.host !== allowed.host) {
      fail(403, 'Start the demo from its own page')
    }
    if (!enableEval) fail(409, 'This demo requires evaluation mode for synthetic orders')
    if (active) fail(409, 'A demo is already running. Try again when it finishes.')

    if (publicOrigin) {
      const now = Date.now()
      const windowMs = 10 * 60 * 1000
      while (recentStarts.length && recentStarts[0] <= now - windowMs) recentStarts.shift()
      if (recentStarts.length >= 6) {
        const seconds = Math.ceil((recentStarts[0] + windowMs - now) / 1000)
        reply.header('Retry-After', seconds)
        fail(429, 'The shared demo is busy. Try again in ' + seconds + ' seconds.')
      }
      recentStarts.push(now)
    }

    const child = spawn(process.execPath, [simulator, '--demo', '--json'], {
      env: { ...process.env, TOMATO_API: localOrigin + '/api' },
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 60000
    })
    active = child
    reply.hijack()
    reply.raw.writeHead(200, {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-store, no-transform',
      'X-Accel-Buffering': 'no'
    })
    reply.raw.flushHeaders()
    child.stdout.pipe(reply.raw, { end: false })
    child.on('error', error => app.log.warn({ name: error.name }, 'Demo process could not start'))
    child.once('close', code => {
      active = undefined
      if (reply.raw.destroyed) return
      if (code !== 0) {
        reply.raw.write(JSON.stringify({
          kind: 'error', message: 'The demo stopped before delivery. Check the API and retry.'
        }) + '\n')
      }
      reply.raw.end()
    })
    reply.raw.once('close', () => {
      if (active === child) child.kill()
    })
  })
}
