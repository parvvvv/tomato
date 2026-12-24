import type { FastifyInstance } from 'fastify'
import { fail } from './orders.ts'

export function registerLimits(app: FastifyInstance) {
  const counts = new Map<string, number>()
  let reset = Date.now() + 10000
  app.addHook('onRequest', async (request, reply) => {
    const route = request.routeOptions.url
    if (!route?.startsWith('/api/')) return
    const now = Date.now()
    if (now >= reset) {
      counts.clear()
      reset = now + 10000
    }
    let caller = request.ip
    if (request.headers.authorization) {
      const user = await request.jwtVerify<{ sub: string }>()
      caller = user.sub
    }
    const key = [caller, request.method, route].join('/')
    const limit = route.endsWith('/location') ? 12 : route === '/api/support/ask' ? 4 : 300
    const count = (counts.get(key) ?? 0) + 1
    counts.set(key, count)
    if (count > limit) {
      reply.header('Retry-After', Math.ceil((reset - now) / 1000))
      fail(429, 'Too many requests')
    }
  })
}
