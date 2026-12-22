import assert from 'node:assert/strict'
import { createHmac, randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { Pool } from 'pg'
import { buildApp } from '../src/app.ts'

test('checkout, payment and order races on Neon', async t => {
  assert.ok(process.env.DATABASE_URL)
  const schema = 'day2_' + randomBytes(10).toString('hex')
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 4 })
  await pool.query('CREATE SCHEMA ' + schema)
  t.after(async () => {
    try {
      await pool.query('DROP SCHEMA ' + schema + ' CASCADE')
    } finally {
      await pool.end()
    }
  })
  async function query(sql: string, values: unknown[] = []) {
    const client = await pool.connect()
    try {
      await client.query('SET search_path TO ' + schema + ', public')
      return await client.query(sql, values)
    } finally {
      client.release()
    }
  }
  await pool.query('CREATE EXTENSION IF NOT EXISTS postgis')
  for (const file of ['001.sql', '002.sql']) {
    await query(await readFile('migrations/' + file, 'utf8'))
  }
  const secret = randomBytes(32).toString('hex')
  const app = await buildApp(query, randomBytes(32).toString('hex'), true, secret)
  t.after(() => app.close())
  const delivery = { lat: 28.6, lng: 77.2 }
  const actors = await app.inject({
    method: 'POST', url: '/api/eval/actors',
    payload: { customers: 2, restaurants: 2, riders: 1, rider_capacity: 2, near: delivery }
  })
  assert.equal(actors.statusCode, 200)
  const { customers, restaurants, riders } = actors.json()
  const auth = (actor: { token: string }) => ({ authorization: 'Bearer ' + actor.token })
  const cart = { restaurant_id: restaurants[0].id, delivery, items: [{ name: 'Pizza', quantity: 2, price: 15000 }] }
  function create(key: string, payload = cart, customer = customers[0]) {
    return app.inject({ method: 'POST', url: '/api/orders', headers: { ...auth(customer), 'idempotency-key': key }, payload })
  }
  const missingKey = await app.inject({ method: 'POST', url: '/api/orders', headers: auth(customers[0]), payload: cart })
  assert.equal(missingKey.statusCode, 400)
  const attempts = await Promise.all(Array.from({ length: 6 }, () => create('first')))
  const order = attempts[0].json()
  assert.ok(order.id, JSON.stringify(order))
  assert.ok(attempts.every(r => r.statusCode === 200 && r.json().id === order.id))
  assert.equal(order.total, 30000)
  assert.equal((await create('first', { ...cart, items: [] })).statusCode, 400)
  assert.equal((await create('first', { ...cart, delivery: { lat: 0, lng: 0 } })).statusCode, 409)
  assert.equal((await create('first', cart, riders[0])).statusCode, 403)
  const second = (await create('first', cart, customers[1])).json()
  assert.notEqual(second.id, order.id)
  const url = '/api/orders/' + order.id
  const read = (actor = customers[0]) => app.inject({ url, headers: auth(actor) })
  const change = (status: string, actor = restaurants[0], id = order.id) => app.inject({
    method: 'POST', url: '/api/orders/' + id + '/status', headers: auth(actor), payload: { status }
  })
  assert.equal((await read(customers[1])).statusCode, 403)
  assert.equal((await read()).json().paid, false)
  assert.equal((await change('ACCEPTED')).statusCode, 409)
  assert.equal((await change('ACCEPTED', restaurants[1])).statusCode, 403)
  function pay(id = 'event1', order_id = order.id, amount = order.total, age = 0, suffix = '') {
    const payload = JSON.stringify({ id, type: 'payment.succeeded', data: { order_id, amount } }, null, 2)
    const timestamp = Math.floor(Date.now() / 1000) - age
    const digest = createHmac('sha256', secret).update(timestamp + '.' + payload).digest('hex')
    return app.inject({
      method: 'POST', url: '/api/payments/webhook', payload: payload + suffix,
      headers: { 'content-type': 'application/json', 'x-signature': 't=' + timestamp + ',v1=' + digest }
    })
  }
  assert.equal((await pay('bad', order.id, order.total, 0, ' ')).statusCode, 401)
  assert.equal((await pay('old', order.id, order.total, 360)).statusCode, 401)
  assert.equal((await pay('wrong', order.id, 1)).statusCode, 400)
  const payments = await Promise.all([pay(), pay()])
  assert.deepEqual(payments.map(r => r.statusCode).sort(), [200, 409])
  assert.equal((await pay('event2')).statusCode, 409)
  assert.equal((await pay('event1', second.id)).statusCode, 409)
  assert.equal((await change('READY')).statusCode, 409)
  assert.equal((await change('ACCEPTED')).json().status, 'ACCEPTED')
  assert.equal((await change('CANCELLED', customers[0])).statusCode, 409)
  const ready = await Promise.all([change('READY'), change('READY')])
  assert.deepEqual(ready.map(r => r.statusCode).sort(), [200, 409])
  assert.equal((await read()).json().status, 'READY')
  assert.equal((await change('PICKED_UP', riders[0])).statusCode, 403)
  await query('UPDATE orders SET rider_id = $1 WHERE id = $2', [riders[0].id, order.id])
  assert.equal((await change('PICKED_UP', riders[0])).json().status, 'PICKED_UP')
  assert.equal((await change('CANCELLED')).statusCode, 409)
  assert.equal((await change('DELIVERED', riders[0])).json().status, 'DELIVERED')
  assert.equal((await change('CANCELLED', customers[1], second.id)).statusCode, 200)
  assert.equal((await pay('late', second.id)).json().needs_reconciliation, true)
  assert.equal((await change('ACCEPTED', restaurants[0], second.id)).statusCode, 409)
})
