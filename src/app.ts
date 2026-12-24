import Fastify from 'fastify'
import jwt from '@fastify/jwt'
import swagger from '@fastify/swagger'
import swaggerUI from '@fastify/swagger-ui'
import { registerActors, type Query } from './actors.ts'

import { registerSupport, type SupportRouter } from './support.ts'
import { registerOperations } from './operations.ts'
import { registerLimits } from './limits.ts'
import { registerTracking } from './tracking.ts'
import { registerRiders } from './riders.ts'
import { registerOrders } from './orders.ts'
import { registerPayments } from './payments.ts'

export async function buildApp(query: Query, secret: string, enableEval: boolean, webhookSecret?: string, wake?: () => void, supportRouter?: SupportRouter) {
  if (secret.length < 32) throw new Error('JWT_SECRET needs at least 32 characters')
  const app = Fastify({ ajv: { customOptions: { coerceTypes: false, removeAdditional: false } } })
  await app.register(jwt, { secret, sign: { expiresIn: '24h' } })
  await app.register(swagger, {
    openapi: {
      info: { title: 'Tomato', version: '0.1.0' },
      components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } } }
    }
  })
  await app.register(swaggerUI, { routePrefix: '/docs' })

  app.setErrorHandler((error: Error & { statusCode?: number }, request, reply) => {
    const status = error.statusCode ?? 500
    const message = status >= 500 ? 'Internal server error' : error.message
    reply.code(status).send({ error: { code: status, message, requestId: request.id } })
  })
  app.setNotFoundHandler((request, reply) => {
    reply.code(404).send({ error: { code: 404, message: 'Route not found', requestId: request.id } })
  })

  app.get('/health', async () => {
    await query('SELECT 1', [])
    return { ok: true }
  })
  registerLimits(app)
  registerTracking(app, query)
  registerSupport(app, query, supportRouter)
  registerOperations(app, query)
  if (enableEval) registerActors(app, query)

  const security = [{ bearer: [] }]
  app.get('/api/me', { schema: { security } }, async request => {
    const { sub, role } = await request.jwtVerify<{ sub: string, role: string }>()
    return { id: sub, role }
  })
  app.get('/api/admin/health', { schema: { security } }, async request => {
    const { role } = await request.jwtVerify<{ role: string }>()
    if (role !== 'admin') throw Object.assign(new Error('Admin required'), { statusCode: 403 })
    await query('SELECT postgis_version()', [])
    return { postgis: true }
  })
  registerRiders(app, query)
  registerOrders(app, query, wake)
  if (webhookSecret) await app.register(child => registerPayments(child, query, webhookSecret))
  return app
}
