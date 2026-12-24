import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { Query } from './actors.ts'
import { fail } from './orders.ts'

type Rider = { id: string }
type Location = { lat: number, lng: number, seq?: number }
const security = [{ bearer: [] }]
const uuid = { type: 'string', format: 'uuid' }
const params = { type: 'object', properties: { id: uuid }, required: ['id'] }
const ticket = { type: 'object', properties: { id: uuid, offerId: uuid }, required: ['id','offerId'] }
const body = {
  type: 'object', required: ['lat','lng'], additionalProperties: false,
  properties: {
    lat: { type: 'number', minimum: -90, maximum: 90 },
    lng: { type: 'number', minimum: -180, maximum: 180 },
    seq: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER }
  }
}

async function verifyRider(request: FastifyRequest<{ Params: Rider }>) {
  const user = await request.jwtVerify<{ sub: string, role: string }>()
  if (user.role !== 'rider' || user.sub !== request.params.id) fail(403, 'Rider access required')
}

export function registerRiders(app: FastifyInstance, query: Query) {
  app.post<{ Params: Rider, Body: Location }>('/api/riders/:id/location', {
    schema: { security, params, body }, preHandler: verifyRider
  }, async request => {
    const { lat, lng, seq } = request.body
    const result = await query(`
      INSERT INTO rider_locations (rider_id, position, seen_at, sample_seq)
      VALUES ($1, ST_SetSRID(ST_MakePoint($2, $3),4326)::geography, clock_timestamp(), $4)
      ON CONFLICT (rider_id) DO UPDATE SET
        position = EXCLUDED.position, seen_at = EXCLUDED.seen_at,
        sample_seq = COALESCE(EXCLUDED.sample_seq, rider_locations.sample_seq)
      WHERE EXCLUDED.seen_at > rider_locations.seen_at AND
        (EXCLUDED.sample_seq IS NULL OR rider_locations.sample_seq IS NULL
         OR EXCLUDED.sample_seq > rider_locations.sample_seq)
      RETURNING seen_at
    `, [request.params.id, lng, lat, seq])
    return { updated: result.rows.length > 0 }
  })

  app.get<{ Params: Rider }>('/api/riders/:id/route', {
    schema: { security, params }, preHandler: verifyRider
  }, async request => {
    const result = await query(`
      SELECT plan.stops FROM orders o JOIN rider_locations l ON l.rider_id = o.rider_id
      CROSS JOIN LATERAL route_plan(o.rider_id, o.id, false) plan
      WHERE o.rider_id = $1 AND o.status IN ('READY','PICKED_UP')
        AND l.seen_at > now() - interval '60 seconds' LIMIT 1
    `, [request.params.id])
    return { stops: result.rows[0]?.stops ?? [] }
  })

  app.get<{ Params: Rider }>('/api/riders/:id/offers', {
    schema: { security, params }, preHandler: verifyRider
  }, async request => {
    const result = await query(`
      SELECT f.id AS offer_id, f.order_id FROM offers f JOIN orders o ON o.id = f.order_id
      JOIN rider_locations l ON l.rider_id = f.rider_id
      WHERE f.rider_id = $1 AND f.closed_at IS NULL AND f.expires_at > clock_timestamp()
        AND o.status = 'READY' AND o.rider_id IS NULL
        AND l.seen_at > clock_timestamp() - interval '60 seconds'
      ORDER BY f.offered_at
    `, [request.params.id])
    return { offers: result.rows }
  })

  app.post<{ Params: Rider & { offerId: string } }>('/api/riders/:id/offers/:offerId/accept', {
    schema: { security, params: ticket }, preHandler: verifyRider
  }, async request => {
    const { id, offerId } = request.params
    const result = await query('SELECT accept_offer($1, $2) AS order_id', [id, offerId])
    const order_id = result.rows[0].order_id
    if (!order_id) fail(409, 'Offer unavailable or expired')
    return { order_id, rider_id: id }
  })
}
