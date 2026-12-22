import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'

export type Query = (sql: string, values: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>
type Batch = {
  riders: number
  restaurants: number
  customers: number
  near: { lat: number, lng: number }
  rider_capacity: number
}

const count = { type: 'integer', minimum: 0, maximum: 1000 }
const body = {
  type: 'object', additionalProperties: false,
  required: ['riders', 'restaurants', 'customers', 'near', 'rider_capacity'],
  properties: {
    riders: count, restaurants: count, customers: count,
    rider_capacity: { type: 'integer', minimum: 1, maximum: 100 },
    near: {
      type: 'object', additionalProperties: false, required: ['lat', 'lng'],
      properties: {
        lat: { type: 'number', minimum: -90, maximum: 90 },
        lng: { type: 'number', minimum: -180, maximum: 180 }
      }
    }
  }
}

export function registerActors(app: FastifyInstance, query: Query) {
  app.post<{ Body: Batch }>('/api/eval/actors', { schema: { body } }, async request => {
    const { riders, restaurants, customers, near, rider_capacity } = request.body
    const rows: { id: string, role: string, capacity?: number }[] = []
    function create(role: 'rider' | 'restaurant' | 'customer', size: number) {
      return Array.from({ length: size }, () => {
        const id = randomUUID()
        const capacity = role === 'rider' ? rider_capacity : undefined
        rows.push({ id, role, capacity })
        const token = app.jwt.sign({ sub: id, role })
        return { id, token, capacity }
      })
    }

    const actors = {
      riders: create('rider', riders),
      restaurants: create('restaurant', restaurants),
      customers: create('customer', customers)
    }
    await query(`
      INSERT INTO actors (id, role, capacity, pickup)
      SELECT id, role, capacity,
        CASE WHEN role = 'restaurant' THEN ST_SetSRID(ST_MakePoint($2, $3), 4326)::geography END
      FROM jsonb_to_recordset($1::jsonb) AS batch(id uuid, role text, capacity integer)
    `, [JSON.stringify(rows), near.lng, near.lat])
    return actors
  })
}
