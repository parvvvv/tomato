import type { FastifyInstance } from 'fastify'
import type { Query } from './actors.ts'
import type { SupportTool } from './gemini.ts'
import { fail } from './orders.ts'

const orderTopic = /\b(order|pizza|food|delivery|rider|driver|courier|restaurant|kitchen)\b/i
const trackingQuestion = /\b(where|when|eta|status|track(?:ing)?|happening|how (?:much )?long(?:er)?|arriv(?:e|al|ing)|delivered|ready|on (?:the|its) way|pick(?:ed)? up|paid|payment)\b/i
const shortTrackingQuestion = /^(?:eta|status|where(?: is|'s) it|when will it (?:arrive|be delivered)|how (?:much )?long(?:er)?(?: will it take)?|is it (?:ready|picked up|delivered|on the way)|why is it (?:late|delayed|taking so long))\s*[?.!]*$/i
const changeRequest = /\b(cancel|refund)\b/i

function isTrackingQuestion(value: string) {
  const question = value.trim().replaceAll('’', "'")
  if (changeRequest.test(question)) return false
  return shortTrackingQuestion.test(question) ||
    (orderTopic.test(question) && (trackingQuestion.test(question) || delayQuestion.test(question)))
}

const delayQuestion = /\b(late|delay(?:ed)?|taking so long|overdue)\b/i
const reasons: Record<string, string> = {
  awaiting_payment: 'Payment is pending.',
  awaiting_restaurant: 'The restaurant has yet to accept the order.',
  preparing: 'The kitchen is preparing your order.',
  preparation_over_target: 'Preparation has passed its estimated time.',
  awaiting_rider: 'Your order is ready and dispatch is looking for a rider.',
  rider_location_stale: 'We have no recent location update from your rider.',
  route_over_estimate: 'The latest route estimate is past the original estimate.',
  unknown: 'We have no confirmed reason for a delay.'
}

export type SupportRouter = (question: string) => Promise<SupportTool | undefined>

export function registerSupport(app: FastifyInstance, query: Query, routeQuestion?: SupportRouter) {
  app.post<{ Body: { order_id: string, question: string } }>('/api/support/ask', {
    bodyLimit: 4096,
    schema: {
      description: 'Ask about the status, ETA or delay of your order. Off-topic questions get a scope reply. Supported questions may be sent to Gemini.',
      security: [{ bearer: [] }],
      body: {
        type: 'object', required: ['order_id', 'question'], additionalProperties: false,
        properties: {
          order_id: { type: 'string', format: 'uuid' },
          question: { type: 'string', maxLength: 400, pattern: '\\S' }
        }
      }
    }
  }, async request => {
    const { sub, role } = await request.jwtVerify<{ sub: string, role: string }>()
    if (role !== 'customer') fail(403, 'Customer required')
    const { order_id, question } = request.body
    const scope = [order_id, sub]
    const owned = await query('SELECT 1 FROM orders WHERE id = $1 AND customer_id = $2', scope)
    if (!owned.rows.length) fail(404, 'Order not found')

    if (!isTrackingQuestion(question)) {
      return {
        answer: 'I can only help with the status, ETA or delay of your order.',
        tool: null, source: 'local', order: null
      }
    }

    const requested = await routeQuestion?.(question)
    const valid = requested === 'get_order' || requested === 'explain_delay'
    const tool = valid ? requested : delayQuestion.test(question) ? 'explain_delay' : 'get_order'

    // Bind the lookup to the verified order and owner. The model supplies no identifiers or SQL.
    const result = await query(`
      SELECT id, status, eta_seconds, delay_reason, delay_risk
      FROM order_insights WHERE id = $1 AND customer_id = $2
    `, scope)
    const order = result.rows[0]
    if (!order) fail(404, 'Order not found')
    const eta = order.status !== 'DELIVERED' && typeof order.eta_seconds === 'number'
      ? ' Estimated arrival in ' + Math.ceil(order.eta_seconds / 60) + ' minutes.'
      : ''
    const explanation = tool === 'explain_delay' && order.delay_reason
      ? ' ' + (reasons[String(order.delay_reason)] ?? reasons.unknown)
      : ''
    return {
      answer: 'Your order status is ' + order.status + '.' + eta + explanation,
      tool, source: valid ? 'gemini' : 'local', order
    }
  })
}
