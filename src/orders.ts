import type { FastifyInstance } from 'fastify'
import type { Query } from './actors.ts'

type Identity = { sub: string, role: string }
type Params = { id: string }
type Checkout = {
  restaurant_id: string
  items: { name: string, quantity: number, price: number }[]
  delivery: { lat: number, lng: number }
}

const uuid = { type: 'string', format: 'uuid' }
const params = { type: 'object', required: ['id'], properties: { id: uuid } }
const security = [{ bearer: [] }]
const body = {
  type: 'object', additionalProperties: false, required: ['restaurant_id', 'items', 'delivery'],
  properties: {
    restaurant_id: uuid,
    items: {
      type: 'array', minItems: 1, maxItems: 100,
      items: {
        type: 'object', additionalProperties: false, required: ['name', 'quantity', 'price'],
        properties: {
          name: { type: 'string', pattern: '\\S', maxLength: 120 },
          quantity: { type: 'integer', minimum: 1, maximum: 100 },
          price: { type: 'integer', minimum: 1, maximum: 10000000 }
        }
      }
    },
    delivery: {
      type: 'object', additionalProperties: false, required: ['lat','lng'],
      properties: {
        lat: { type: 'number', minimum: -90, maximum: 90 },
        lng: { type: 'number', minimum: -180, maximum: 180 }
      }
    }
  }
}
const headers = {
  type: 'object', required: ['idempotency-key'],
  properties: { 'idempotency-key': { type: 'string', pattern: '\\S', maxLength: 200 } }
}
const fields = 'id, customer_id, restaurant_id, rider_id, items, delivery, total, status, paid_at IS NOT NULL AS paid'

export function fail(statusCode: number, message: string): never {
  throw Object.assign(new Error(message), { statusCode })
}

export function registerOrders(app: FastifyInstance, query: Query, wake?: () => void) {
  app.post<{ Body: Checkout }>('/api/orders', { schema: { security, headers, body } }, async request => {
    const customer = await request.jwtVerify<Identity>()
    if (customer.role !== 'customer') fail(403, 'Customer required')
    const { restaurant_id, items, delivery } = request.body
    const total = items.reduce((sum, item) => sum + item.quantity * item.price, 0)
    if (total > 2147483647) fail(400, 'Order total exceeds the supported limit')
    const key = request.headers['idempotency-key']
    const result = await query(`
      INSERT INTO orders (customer_id, restaurant_id, creation_key, items, delivery, total)
      SELECT $1, id, $3, $4, $5, $6 FROM actors WHERE id = $2 AND role = 'restaurant'
      ON CONFLICT (customer_id, creation_key) DO UPDATE SET creation_key = EXCLUDED.creation_key
      WHERE orders.restaurant_id = EXCLUDED.restaurant_id
        AND orders.items = EXCLUDED.items AND orders.delivery = EXCLUDED.delivery
      RETURNING ${fields}
    `, [customer.sub, restaurant_id, key, JSON.stringify(items), delivery, total])
    if (result.rows[0]) return result.rows[0]
    const restaurant = await query("SELECT id FROM actors WHERE id = $1 AND role = 'restaurant'", [restaurant_id])
    if (!restaurant.rows.length) fail(404, 'Restaurant not found')
    fail(409, 'Idempotency key already used for different input')
  })

  app.get<{ Params: Params }>('/api/orders/:id', { schema: { security, params } }, async request => {
    const user = await request.jwtVerify<Identity>()
    const result = await query(`SELECT ${fields} FROM orders WHERE id = $1`, [request.params.id])
    const order = result.rows[0]
    if (!order) fail(404, 'Order not found')
    if (user.role !== 'admin' && order[user.role + '_id'] !== user.sub) fail(403, 'Access denied')
    return order
  })

  const status = { type: 'string', enum: ['ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED'] }
  const change = { type: 'object', required: ['status'], additionalProperties: false, properties: { status } }
  app.post<{ Params: Params, Body: { status: string } }>('/api/orders/:id/status', {
    schema: { security, params, body: change }
  }, async request => {
    const user = await request.jwtVerify<Identity>()
    const next = request.body.status
    const id = request.params.id
    const result = await query(`
      UPDATE orders SET status = $2,
        accepted_at = CASE WHEN $2 = 'ACCEPTED' THEN now() ELSE accepted_at END,
        ready_at = CASE WHEN $2 = 'READY' THEN now() ELSE ready_at END
      WHERE id = $1 AND (
        ($3 = 'restaurant' AND restaurant_id::text = $4 AND (
          ($2 = 'ACCEPTED' AND status = 'PLACED' AND paid_at IS NOT NULL)
          OR ($2 = 'READY' AND status = 'ACCEPTED')))
        OR ($3 = 'rider' AND rider_id::text = $4 AND (
          ($2 = 'PICKED_UP' AND status = 'READY')
          OR ($2 = 'DELIVERED' AND status = 'PICKED_UP')))
        OR ($2 = 'CANCELLED' AND (
          ($3 = 'customer' AND customer_id::text = $4 AND status = 'PLACED')
          OR (status IN ('PLACED','ACCEPTED','READY') AND (
            $3 = 'admin' OR ($3 = 'restaurant' AND restaurant_id::text = $4)))))
      ) RETURNING ${fields}
    `, [id, next, user.role, user.sub])
    if (result.rows[0]) {
      if (next === 'READY') wake?.()
      return result.rows[0]
    }
    const lookup = await query('SELECT customer_id, restaurant_id, rider_id FROM orders WHERE id = $1', [id])
    const order = lookup.rows[0]
    if (!order) fail(404, 'Order not found')
    const owner = order[user.role + '_id'] === user.sub
    const allowed = next === 'CANCELLED'
      ? user.role === 'admin' || (owner && user.role !== 'rider')
      : owner && user.role === (['ACCEPTED','READY'].includes(next) ? 'restaurant' : 'rider')
    if (!allowed) fail(403, 'Access denied')
    fail(409, 'Check the current status and payment before this transition')
  })
}
