import { createHmac, timingSafeEqual } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { Query } from './actors.ts'
import { fail } from './orders.ts'

type Payment = { id: string, type: string, data: { order_id: string, amount: number } }
const body = {
  type: 'object', required: ['id', 'type', 'data'],
  properties: {
    id: { type: 'string', pattern: '\\S', maxLength: 200 },
    type: { type: 'string', const: 'payment.succeeded' },
    data: {
      type: 'object', required: ['order_id', 'amount'],
      properties: {
        order_id: { type: 'string', format: 'uuid' },
        amount: { type: 'integer', minimum: 1, maximum: 2147483647 }
      }
    }
  }
}

export async function registerPayments(app: FastifyInstance, query: Query, secret: string) {
  // Only this plugin needs the original bytes before JSON parsing.
  app.removeAllContentTypeParsers()
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, async (request: FastifyRequest, bytes: Buffer) => {
    const signature = request.headers['x-signature']
    const parts = typeof signature === 'string' && /^t=(\d{10}),v1=([a-fA-F0-9]{64})$/.exec(signature)
    if (!parts || Math.abs(Date.now() / 1000 - Number(parts[1])) > 300) fail(401, 'Bad or stale signature')
    const expected = createHmac('sha256', secret).update(parts[1] + '.').update(bytes).digest()
    if (!timingSafeEqual(expected, Buffer.from(parts[2], 'hex'))) fail(401, 'Bad signature')
    try {
      return JSON.parse(bytes.toString())
    } catch {
      fail(400, 'Invalid JSON')
    }
  })
  const headers = { type: 'object', required: ['x-signature'], properties: { 'x-signature': { type: 'string' } } }
  app.post<{ Body: Payment }>('/api/payments/webhook', { schema: { headers, body } }, async request => {
    const { id, data } = request.body
    try {
      const result = await query(`
        UPDATE orders SET payment_event = $2, paid_at = now()
        WHERE id = $1 AND total = $3 AND paid_at IS NULL
        RETURNING id, status, total, status = 'CANCELLED' AS needs_reconciliation
      `, [data.order_id, id, data.amount])
      if (result.rows[0]) return result.rows[0]
    } catch (error) {
      if ((error as { code?: string }).code === '23505') fail(409, 'Duplicate event')
      throw error
    }
    const lookup = await query('SELECT total FROM orders WHERE id = $1', [data.order_id])
    if (!lookup.rows.length) fail(404, 'Order not found')
    if (lookup.rows[0].total !== data.amount) fail(400, 'Payment amount mismatch')
    fail(409, 'Payment already recorded')
  })
}
