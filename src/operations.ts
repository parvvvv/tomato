import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { Query } from './actors.ts'
import { fail } from './orders.ts'

async function requireAdmin(request: FastifyRequest) {
  const { role } = await request.jwtVerify<{ role: string }>()
  if (role !== 'admin') fail(403, 'Admin required')
}

export function registerOperations(app: FastifyInstance, query: Query) {
  const security = [{ bearer: [] }]
  app.get('/api/admin/operations', { schema: { security } }, async request => {
    await requireAdmin(request)
    const result = await query(`
      WITH reasons AS (
        SELECT delay_reason, delay_risk, count(*)::int AS orders
        FROM order_insights WHERE status IN ('ACCEPTED','READY','PICKED_UP')
        GROUP BY delay_reason, delay_risk
      ), first_offer AS (
        SELECT order_id, min(offered_at) AS sent_at FROM offers
        WHERE offered_at > now() - interval '15 minutes' GROUP BY order_id
      )
      SELECT
        (SELECT count(*)::int FROM rider_locations WHERE seen_at > now() - interval '60 seconds') AS online_riders,
        (SELECT count(*)::int FROM orders WHERE status = 'READY' AND rider_id IS NULL) AS waiting_orders,
        (SELECT COALESCE(json_agg(reasons ORDER BY delay_reason, delay_risk), '[]') FROM reasons) AS delays,
        (SELECT round(avg(extract(epoch FROM sent_at - ready_at)), 2)::float8
          FROM first_offer JOIN orders ON orders.id = first_offer.order_id
          WHERE ready_at > now() - interval '15 minutes') AS mean_seconds_to_first_offer
    `, [])
    return result.rows[0]
  })

  app.get<{ Params: { id: string } }>('/api/admin/orders/:id/dispatch-history', {
    schema: {
      security,
      params: { type: 'object', required: ['id'], properties: { id: { type: 'string', format: 'uuid' } } }
    }
  }, async request => {
    await requireAdmin(request)
    const result = await query(`
      SELECT id, ready_at, last_dispatch_miss_at, COALESCE((
        SELECT json_agg(attempt ORDER BY offered_at DESC) FROM (
          SELECT rider_id, offered_at, expires_at, closed_at, accepted_at, radius_m, distance_m, nearer_riders,
            CASE
              WHEN accepted_at IS NOT NULL THEN 'accepted'
              WHEN closed_at IS NOT NULL AND closed_at < expires_at THEN 'closed_early'
              WHEN expires_at <= now() THEN 'expired'
              WHEN o.status <> 'READY' THEN 'order_closed'
              ELSE 'pending'
            END AS outcome
          FROM offers WHERE order_id = o.id ORDER BY offered_at DESC LIMIT 50
        ) attempt
      ), '[]') AS attempts FROM orders o WHERE o.id = $1
    `, [request.params.id])
    if (!result.rows[0]) fail(404, 'Order not found')
    return result.rows[0]
  })
}
