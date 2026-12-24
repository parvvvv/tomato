import type { FastifyInstance } from 'fastify'
import type { ServerResponse } from 'node:http'
import type { Query } from './actors.ts'
import { fail } from './orders.ts'

type Stream = {
  id: string
  response: ServerResponse
  expires: number
  last?: string
}

const snapshots = `
  SELECT o.id, o.status, o.rider_id, l.seen_at,
    CASE WHEN l.seen_at > now() - interval '60 seconds' THEN
      json_build_object('lat', ST_Y(l.position::geometry), 'lng', ST_X(l.position::geometry))
    END AS location,
    CASE WHEN o.status = 'DELIVERED' THEN 0
      WHEN o.status IN ('READY','PICKED_UP') AND l.seen_at > now() - interval '60 seconds'
      THEN (SELECT eta_seconds FROM route_plan(o.rider_id, o.id, false))
    END AS eta_seconds
  FROM orders o LEFT JOIN rider_locations l ON l.rider_id = o.rider_id
    AND o.status IN ('READY','PICKED_UP')
  WHERE o.id = ANY($1::uuid[])`

function send(stream: Stream, row: Record<string, unknown>) {
  const response = stream.response
  if (Date.now() >= stream.expires || response.writableNeedDrain) return response.end()
  const data = JSON.stringify(row)
  if (stream.last !== data) {
    stream.last = data
    response.write('event: order\ndata: ' + data + '\n\n')
  }
  if (row.status === 'DELIVERED' || row.status === 'CANCELLED') response.end()
}

export function registerTracking(app: FastifyInstance, query: Query) {
  const streams = new Set<Stream>()
  let reading = false
  // Share one database read across subscribers, including multiple viewers of the same order.
  const poll = setInterval(async () => {
    if (reading || !streams.size) return
    reading = true
    const active = [...streams]
    try {
      const ids = [...new Set(active.map(stream => stream.id))]
      const result = await query(snapshots, [ids])
      const rows = new Map(result.rows.map(row => [row.id, row]))
      for (const stream of active) {
        const row = rows.get(stream.id)
        if (streams.has(stream) && row) send(stream, row)
      }
    } catch {
      for (const stream of active) stream.response.end()
    } finally {
      reading = false
    }
  }, 750)
  const heartbeat = setInterval(() => {
    for (const stream of streams) stream.response.write(': keepalive\n\n')
  }, 15000)
  app.addHook('preClose', async () => {
    clearInterval(poll)
    clearInterval(heartbeat)
    for (const stream of streams) stream.response.end()
  })

  app.get<{ Params: { id: string } }>('/api/orders/:id/track', {
    schema: {
      security: [{ bearer: [] }],
      description: 'Customer SSE. Each order event carries status, rider_id, location, seen_at and eta_seconds. Reconnect for a fresh snapshot.',
      params: { type: 'object', required: ['id'], properties: { id: { type: 'string', format: 'uuid' } } }
    }
  }, async (request, reply) => {
    const user = await request.jwtVerify<{ sub: string, role: string, exp: number }>()
    const id = request.params.id
    if (user.role !== 'customer') fail(403, 'Customer required')
    const result = await query(snapshots + ' AND o.customer_id = $2', [[id], user.sub])
    if (!result.rows.length) fail(404, 'Order not found')
    if (reply.raw.destroyed) return
    reply.hijack()
    const response = reply.raw
    response.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no'
    })
    const stream = { id, response, expires: user.exp * 1000 }
    streams.add(stream)
    response.once('close', () => streams.delete(stream))
    send(stream, result.rows[0])
  })
}
