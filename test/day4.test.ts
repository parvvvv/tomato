import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import test from 'node:test'
import { buildApp } from '../src/app.ts'
import { dispatchBatch } from '../src/dispatch.ts'
import { cloudDatabase } from './cloud.ts'

const secret = () => randomBytes(32).toString('hex')
const auth = (actor: { token: string }) => ({ authorization: 'Bearer ' + actor.token })

async function* events(response: Response) {
  assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/)
  let buffer = ''
  for await (const chunk of response.body!.pipeThrough(new TextDecoderStream())) {
    buffer += chunk
    const frames = buffer.split('\n\n')
    buffer = frames.pop()!
    for (const frame of frames) {
      if (frame.startsWith('event: order')) yield JSON.parse(frame.split('data: ')[1])
    }
  }
}

test('owner-only tracking follows a shared route and closes on delivery', { timeout: 45000 }, async t => {
  const query = await cloudDatabase(t)
  const app = await buildApp(query, secret(), true)
  t.after(() => app.close())
  const base = await app.listen({ host: '127.0.0.1', port: 0 })
  const response = await app.inject({
    method: 'POST', url: '/api/eval/actors',
    payload: { riders: 1, restaurants: 1, customers: 2, rider_capacity: 2, near: { lat: 28, lng: 77 } }
  })
  const { customers: [buyer, other], restaurants: [kitchen], riders: [rider] } = response.json()
  const path = '/api/riders/' + rider.id
  const ping = (lat: number) => app.inject({
    method: 'POST', url: path + '/location', headers: auth(rider), payload: { lat, lng: 77 }
  })
  const route = async () => (await app.inject({ url: path + '/route', headers: auth(rider) })).json().stops
  const orders = await query(`
    INSERT INTO orders(customer_id,restaurant_id,creation_key,items,delivery,total,status,paid_at,payment_event,ready_at)
    VALUES ($1,$3,'a','[]','{"lat":28.02,"lng":77}',100,'READY',now(),'a',now()),
           ($2,$3,'b','[]','{"lat":28.021,"lng":77}',100,'READY',now(),'b',now())
    RETURNING id, customer_id
  `, [buyer.id, other.id, kitchen.id])
  const id = orders.rows.find(row => row.customer_id === buyer.id)!.id
  const url = base + '/api/orders/' + id + '/track'
  assert.equal((await fetch(url, { headers: auth(other) })).status, 404)
  assert.equal((await fetch(url, { headers: auth(rider) })).status, 403)
  const stream = events(await fetch(url, { headers: auth(buyer), signal: AbortSignal.timeout(30000) }))
  const next = async () => (await stream.next()).value
  assert.equal((await next()).eta_seconds, null)
  await ping(28)
  await dispatchBatch(query)
  const inbox = await app.inject({ url: path + '/offers', headers: auth(rider) })
  assert.equal(inbox.json().offers.length, 2)
  for (const offer of inbox.json().offers) {
    const accepted = await app.inject({
      method: 'POST', url: path + '/offers/' + offer.offer_id + '/accept', headers: auth(rider)
    })
    assert.equal(accepted.statusCode, 200)
  }
  const assigned = await next()
  assert.equal(assigned.rider_id, rider.id)
  assert.ok(assigned.eta_seconds > 0)
  assert.equal(assigned.stops, undefined)
  assert.equal((await route()).length, 4)
  const status = (order: string, value: string, actor = rider) => app.inject({
    method: 'POST', url: '/api/orders/' + order + '/status', headers: auth(actor), payload: { status: value }
  })
  const partner = orders.rows.find(row => row.customer_id === other.id)!.id
  assert.equal((await status(partner, 'CANCELLED', kitchen)).statusCode, 200)
  assert.equal((await route()).length, 2)
  assert.equal((await status(id, 'PICKED_UP')).statusCode, 200)
  let picked = await next()
  while (picked.status !== 'PICKED_UP') picked = await next()
  await ping(28.019)
  const moved = await next()
  assert.equal(moved.location.lat, 28.019)
  assert.ok(moved.eta_seconds < picked.eta_seconds)
  await query("UPDATE rider_locations SET seen_at = now() - interval '61 seconds'")
  const stale = await next()
  assert.equal(stale.location, null)
  assert.equal(stale.eta_seconds, null)
  await ping(28.02)
  assert.ok((await next()).location)
  assert.equal((await status(id, 'DELIVERED')).statusCode, 200)
  assert.equal((await next()).eta_seconds, 0)
  assert.ok((await stream.next()).done)
  const reconnect = events(await fetch(url, { headers: auth(buyer) }))
  assert.equal((await reconnect.next()).value.status, 'DELIVERED')
  assert.ok((await reconnect.next()).done)
})

test('an overloaded area expands the search and rejects incompatible trips', async t => {
  const query = await cloudDatabase(t)
  const app = await buildApp(query, secret(), true)
  t.after(() => app.close())
  const actors = await app.inject({
    method: 'POST', url: '/api/eval/actors',
    payload: { riders: 1, restaurants: 1, customers: 1, rider_capacity: 2, near: { lat: 28, lng: 77 } }
  })
  const { customers: [buyer], riders: [rider], restaurants: [kitchen] } = actors.json()
  await query('INSERT INTO rider_locations VALUES ($1, ST_MakePoint(77,28.04)::geography, now(), 1)', [rider.id])
  await query(`
    INSERT INTO orders(customer_id,restaurant_id,creation_key,items,delivery,total,status,paid_at,payment_event,ready_at)
    VALUES ($1,$2,'a','[]','{"lat":28.05,"lng":77}',100,'READY',now(),'a',now()),
           ($1,$2,'b','[]','{"lat":27.95,"lng":77}',100,'READY',now(),'b',now())
  `, [buyer.id, kitchen.id])
  await dispatchBatch(query)
  assert.equal((await query('SELECT * FROM offers')).rows.length, 0)
  await query("UPDATE orders SET retry_at = now(), ready_at = now() - interval '6 seconds'")
  await dispatchBatch(query)
  assert.equal((await query('SELECT * FROM offers')).rows.length, 1)
  await query("UPDATE orders SET status = 'CANCELLED'")
  await query("UPDATE rider_locations SET position = ST_MakePoint(77,28.06)::geography, seen_at = now()")
  await query(`
    INSERT INTO orders(customer_id,restaurant_id,creation_key,items,delivery,total,status,paid_at,payment_event,ready_at)
    SELECT $1, $2, gen_random_uuid(), '[]', '{"lat":28,"lng":77}', 100, 'READY', now(), gen_random_uuid(), now()
    FROM generate_series(1,9)
  `, [buyer.id, kitchen.id])
  await dispatchBatch(query)
  assert.equal((await query('SELECT * FROM occupied_slots')).rows.length, 2)
})

test('a GPS burst receives a retry time without blocking other riders', async t => {
  const app = await buildApp(async () => ({ rows: [] }), secret(), false)
  t.after(() => app.close())
  const ping = (id: string) => app.inject({
    method: 'POST', url: '/api/riders/' + id + '/location',
    headers: auth({ token: app.jwt.sign({ sub: id, role: 'rider' }) }), payload: { lat: 28, lng: 77 }
  })
  const id = '80ddaca2-2810-419a-8d70-1545b9061096'
  for (let i = 0; i < 12; i++) assert.equal((await ping(id)).statusCode, 200)
  const blocked = await ping(id)
  assert.equal(blocked.statusCode, 429)
  assert.ok(Number(blocked.headers['retry-after']) > 0)
  assert.equal((await ping('80ddaca2-2810-419a-8d70-1545b9061097')).statusCode, 200)
})

test('two opposite deliveries allow 299 and 300 seconds but reject 301', async t => {
  const query = await cloudDatabase(t)
  const app = await buildApp(query, secret(), true)
  t.after(() => app.close())
  const actors = await app.inject({
    method: 'POST', url: '/api/eval/actors',
    payload: { riders: 1, restaurants: 1, customers: 1, rider_capacity: 2, near: { lat: 0, lng: 0 } }
  })
  const { customers: [buyer], riders: [rider], restaurants: [kitchen] } = actors.json()
  await query('INSERT INTO rider_locations VALUES ($1, ST_MakePoint(0,0)::geography, now(), 1)', [rider.id])
  for (const seconds of [299, 300, 301]) {
    // Equal opposite trips add two 30-second stops and the distance between customers.
    const metres = (seconds - 60 - 0.5) / 0.18 / 2
    const orders = await query(`
      INSERT INTO orders(customer_id,restaurant_id,creation_key,items,delivery,total,status,paid_at,payment_event,ready_at)
      SELECT $1,$2,gen_random_uuid(),'[]',
        jsonb_build_object('lat',0,'lng', ST_X(ST_Project(ST_MakePoint(0,0)::geography, $3::float8, direction * pi()/2)::geometry)),
        100,'READY',now(),gen_random_uuid(),now()
      FROM (VALUES (-1),(1)) AS sides(direction) RETURNING id
    `, [buyer.id, kitchen.id, metres])
    await dispatchBatch(query)
    const occupied = await query('SELECT order_id FROM occupied_slots')
    assert.equal(occupied.rows.length, seconds <= 300 ? 2 : 1)
    const target = orders.rows.find(row => row.id !== occupied.rows[0].order_id)!.id
    const plan = await query('SELECT extra_seconds FROM route_plan($1,$2,true)', [rider.id, target])
    assert.equal(plan.rows[0].extra_seconds, seconds)

    await query("UPDATE orders SET status = 'CANCELLED'")
  }
})

test('a pickup and GPS change invalidate the pending second trip', async t => {
  const query = await cloudDatabase(t)
  const app = await buildApp(query, secret(), true)
  t.after(() => app.close())
  const actors = await app.inject({
    method: 'POST', url: '/api/eval/actors',
    payload: { riders: 1, restaurants: 1, customers: 1, rider_capacity: 2, near: { lat: 28, lng: 77 } }
  })
  const { customers: [buyer], riders: [rider], restaurants: [kitchen] } = actors.json()
  await query('INSERT INTO rider_locations VALUES ($1, ST_MakePoint(77,28)::geography, now(), 1)', [rider.id])
  await query(`
    INSERT INTO orders(customer_id,restaurant_id,creation_key,items,delivery,total,status,paid_at,payment_event,ready_at)
    VALUES ($1,$2,'first','[]','{"lat":28.04,"lng":77}',100,'READY',now(),'one',now()),
           ($1,$2,'second','[]','{"lat":28.041,"lng":77}',100,'READY',now(),'two',now())
  `, [buyer.id, kitchen.id])
  await dispatchBatch(query)
  const tickets = await query('SELECT id FROM offers ORDER BY offered_at')
  assert.equal(tickets.rows.length, 2)
  await query('SELECT accept_offer($1, $2)', [rider.id, tickets.rows[0].id])
  await query("UPDATE orders SET status = 'PICKED_UP' WHERE rider_id IS NOT NULL")
  await query('UPDATE rider_locations SET position = ST_MakePoint(77,28.02)::geography')
  const changed = await query('SELECT accept_offer($1, $2) AS accepted', [rider.id, tickets.rows[1].id])
  assert.equal(changed.rows[0].accepted, null)
  assert.equal((await query('SELECT * FROM occupied_slots')).rows.length, 1)
})
