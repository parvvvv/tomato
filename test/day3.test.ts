import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import test from 'node:test'
import { buildApp } from '../src/app.ts'
import { dispatchBatch, dispatchWorker } from '../src/dispatch.ts'
import { cloudDatabase } from './cloud.ts'

type Actor = { id: string, token: string }
type Offer = { offer_id: string, order_id: string }

test('nearest rider, expiry, competing workers and capacity on Neon', async t => {
  const query = await cloudDatabase(t)
  const app = await buildApp(query, randomBytes(32).toString('hex'), true)
  t.after(() => app.close())
  const batch = await app.inject({
    method: 'POST', url: '/api/eval/actors',
    payload: { riders: 3, rider_capacity: 2, customers: 1, restaurants: 1, near: { lat: 28, lng: 77 } }
  })
  const { riders, customers, restaurants } = batch.json()
  const [near, far, outside] = riders
  const auth = (actor: Actor) => ({ authorization: 'Bearer ' + actor.token })
  const route = (actor: Actor) => '/api/riders/' + actor.id
  const ping = (actor: Actor, lat: number, seq?: number) => app.inject({
    method: 'POST', url: route(actor) + '/location', headers: auth(actor), payload: { lat, lng: 77, seq }
  })
  async function offers(actor: Actor): Promise<Offer[]> {
    const response = await app.inject({ url: route(actor) + '/offers', headers: auth(actor) })
    assert.equal(response.statusCode, 200)
    return response.json().offers
  }
  const accept = (actor: Actor, offer: Offer) => app.inject({
    method: 'POST', url: route(actor) + '/offers/' + offer.offer_id + '/accept', headers: auth(actor)
  })
  async function prepare(count: number) {
    await query(`
      INSERT INTO orders(customer_id, restaurant_id, creation_key, items, delivery, total, payment_event, paid_at, status, ready_at)
      SELECT $1, $2, gen_random_uuid(), '[]', '{"lat":28.001,"lng":77}', 100, gen_random_uuid(), now(), 'READY', now()
      FROM generate_series(1, $3::integer)
    `, [customers[0].id, restaurants[0].id, count])
  }
  async function runWorkers() {
    await Promise.all([dispatchBatch(query), dispatchBatch(query)])
  }

  assert.equal((await ping(near, 91)).statusCode, 400)
  assert.equal((await app.inject({ url: route(near) + '/offers', headers: auth(far) })).statusCode, 403)
  await ping(outside, 29)
  await prepare(1)
  await runWorkers()
  assert.deepEqual(await offers(outside), [])
  await query("UPDATE orders SET retry_at = '-infinity'")
  await ping(near, 28.001, 2)
  assert.equal((await ping(near, 29, 1)).json().updated, false)
  await ping(far, 28.01)
  await runWorkers()
  const [first] = await offers(near)
  assert.ok(first)
  assert.equal((await accept(far, first)).statusCode, 409)
  await query("UPDATE offers SET expires_at = clock_timestamp()")
  assert.equal((await accept(near, first)).statusCode, 409)
  await runWorkers()
  const [replacement] = await offers(far)
  assert.equal(replacement.order_id, first.order_id)
  const race = await Promise.all([accept(near, first), accept(far, replacement), accept(far, replacement)])
  assert.deepEqual(race.map(r => r.statusCode), [409, 200, 200])
  const saved = await query('SELECT rider_id FROM orders WHERE id = $1', [first.order_id])
  assert.equal(saved.rows[0].rider_id, far.id)

  // Let the queue deadline pass without any response from the first rider.
  await prepare(1)
  await dispatchBatch(query)
  const [ignored] = await offers(near)
  await query("UPDATE offers SET expires_at = now() WHERE id = $1", [ignored.offer_id])
  await query("UPDATE orders SET retry_at = now() WHERE id = $1", [ignored.order_id])
  await dispatchBatch(query)
  const [retry] = await offers(far)
  assert.equal(retry.order_id, ignored.order_id)
  assert.equal((await accept(near, ignored)).statusCode, 409)
  await query("UPDATE orders SET status = 'CANCELLED' WHERE id = $1", [ignored.order_id])

  await query("UPDATE rider_locations SET seen_at = clock_timestamp() - interval '60 seconds' WHERE rider_id = $1", [far.id])
  await prepare(35)
  await runWorkers()
  await runWorkers()
  assert.deepEqual(await offers(far), [])
  const pending = await offers(near)
  assert.equal(pending.length, 2)
  const accepted = await Promise.all(pending.map(offer => accept(near, offer)))
  assert.ok(accepted.every(r => r.statusCode === 200))
  const load = await query('SELECT rider_load_count($1) AS occupied', [near.id])
  assert.equal(load.rows[0].occupied, 2)
  const cancel = (id: string) => app.inject({
    method: 'POST', url: '/api/orders/' + id + '/status', headers: auth(restaurants[0]), payload: { status: 'CANCELLED' }
  })
  assert.equal((await cancel(pending[0].order_id)).statusCode, 200)
  await query("UPDATE orders SET retry_at = '-infinity' WHERE rider_id IS NULL")
  await runWorkers()
  const after = await offers(near)
  assert.equal(after.length, 1)
  await cancel(after[0].order_id)
  assert.equal((await accept(near, after[0])).statusCode, 409)
  assert.deepEqual(await offers(near), [])
})

test('100 riders and 300 ready orders reserve exactly 200 slots', async t => {
  const query = await cloudDatabase(t)
  await query(`
    WITH fleet AS (
      INSERT INTO actors(id, role, capacity)
      SELECT gen_random_uuid(), 'rider', 2 FROM generate_series(1,100) RETURNING id
    )
    INSERT INTO rider_locations(rider_id, position, seen_at)
    SELECT id, ST_MakePoint(77,28)::geography, now() FROM fleet
  `)
  await query(`
    WITH kitchen AS (
      INSERT INTO actors(id, role, pickup) VALUES (gen_random_uuid(), 'restaurant', ST_MakePoint(77,28)::geography)
      RETURNING id
    ), buyer AS (
      INSERT INTO actors(id, role) VALUES (gen_random_uuid(), 'customer') RETURNING id
    )
    INSERT INTO orders(customer_id, restaurant_id, creation_key, items, delivery, total, payment_event, paid_at, status, ready_at)
    SELECT buyer.id, kitchen.id, gen_random_uuid(), '[]', '{"lat":28.001,"lng":77}', 100, gen_random_uuid(), now(), 'READY', now()
    FROM buyer, kitchen, generate_series(1,300)
  `)
  for (let round = 0; round < 10; round++) {
    await Promise.all([dispatchBatch(query), dispatchBatch(query)])
  }
  const totals = await query(`
    SELECT count(*)::int AS reservations, count(DISTINCT order_id)::int AS orders,
      max(rider_load_count(rider_id)) AS peak FROM offers WHERE closed_at IS NULL
  `)
  assert.deepEqual(totals.rows[0], { reservations: 200, orders: 200, peak: 2 })
})

test('a replacement worker recovers a committed READY order', { timeout: 20000 }, async t => {
  const query = await cloudDatabase(t)
  const app = await buildApp(query, randomBytes(32).toString('hex'), true)
  t.after(() => app.close())
  const near = { lat: 28, lng: 77 }
  const response = await app.inject({
    method: 'POST', url: '/api/eval/actors',
    payload: { riders: 1, rider_capacity: 1, customers: 1, restaurants: 1, near }
  })
  const { riders, customers, restaurants } = response.json()
  const rider = riders[0]
  await query(`
    INSERT INTO orders(customer_id, restaurant_id, creation_key, items, delivery, total, payment_event, paid_at, status, ready_at)
    VALUES ($1, $2, 'restart', '[]', '{"lat":28.001,"lng":77}', 100, 'paid', now(), 'READY', now())
  `, [customers[0].id, restaurants[0].id])
  await dispatchBatch(query)
  const headers = { authorization: 'Bearer ' + rider.token }
  const path = '/api/riders/' + rider.id
  await app.inject({ method: 'POST', url: path + '/location', headers, payload: near })
  const worker = dispatchWorker(query)
  t.after(() => worker.stop())
  worker.wake()
  for (let attempt = 0; attempt < 12; attempt++) {
    const inbox = await app.inject({ url: path + '/offers', headers })
    if (inbox.json().offers.length === 1) return
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  assert.fail('The new worker did not recover the queued order')
})
