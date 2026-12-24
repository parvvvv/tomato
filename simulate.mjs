import assert from 'node:assert/strict'
import { randomUUID, createHmac } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'

const base = 'https://tomato-parvvvv.onrender.com/api'
const secret = process.env.WEBHOOK_SECRET
assert.ok(secret, 'Set WEBHOOK_SECRET in .env')
async function call(path, actor, body, headers = {}) {
  if (actor) headers.authorization = 'Bearer ' + actor.token
  if (body) headers['content-type'] = 'application/json'
  const response = await fetch(base + path, {
    method: body ? 'POST' : 'GET', headers, body: JSON.stringify(body)
  })
  if (!response.ok) throw new Error(path + ' returned ' + response.status)
  return response.json()
}

const near = { lat: 24 + Math.random(), lng: 75 + Math.random() }
const { customers, restaurants: [kitchen], riders: [rider] } = await call('/eval/actors', null, {
  customers: 2, restaurants: 1, riders: 1, rider_capacity: 2, near
})
const riderPath = '/riders/' + rider.id
const move = offset => call(riderPath + '/location', rider, { ...near, lat: near.lat + offset })
const change = (id, status, actor) => call('/orders/' + id + '/status', actor, { status })

async function prepare(customer, index) {
  const order = await call('/orders', customer, {
    restaurant_id: kitchen.id, items: [{ name: 'Pizza', price: 15000, quantity: 2 }],
    delivery: { ...near, lat: near.lat + 0.01 + index * 0.001 }
  }, { 'Idempotency-Key': randomUUID() })
  const event = { id: randomUUID(), type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } }
  const time = Math.floor(Date.now() / 1000)
  const digest = createHmac('sha256', secret).update(time + '.' + JSON.stringify(event)).digest('hex')
  await call('/payments/webhook', null, event, { 'X-Signature': 't=' + time + ',v1=' + digest })
  await change(order.id, 'ACCEPTED', kitchen)
  return order.id
}

async function watch(id) {
  const response = await fetch(base + '/orders/' + id + '/track', {
    headers: { authorization: 'Bearer ' + customers[0].token }, signal: AbortSignal.timeout(45000)
  })
  assert.equal(response.status, 200)
  const updates = []
  let buffer = ''
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    buffer += chunk
    const lines = buffer.split('\n')
    buffer = lines.pop()
    for (const line of lines) {
      if (!line.startsWith('data: ')) continue
      const snapshot = JSON.parse(line.slice(6))
      assert.equal(snapshot.id, id)
      assert.equal(snapshot.stops, undefined)
      updates.push(snapshot)
      console.log(snapshot.status, snapshot.location?.lat, snapshot.eta_seconds)
    }
  }
  assert.equal(updates.at(-1).status, 'DELIVERED')
  const moving = updates.filter(row => row.status === 'PICKED_UP')
  assert.ok(moving.length >= 2 && moving.at(-1).eta_seconds < moving[0].eta_seconds)
}

const ids = await Promise.all(customers.map(prepare))
await move(0)
const tracking = watch(ids[0]).catch(error => error)
await Promise.all(ids.map(id => change(id, 'READY', kitchen)))
for (let attempt = 0; attempt < 20; attempt++) {
  const { offers } = await call(riderPath + '/offers', rider)
  if (offers.length === 2) {
    for (const offer of offers) {
      assert.ok(ids.includes(offer.order_id))
      await call(riderPath + '/offers/' + offer.offer_id + '/accept', rider, {})
    }
    break
  }
  await wait(500)
}
const { stops } = await call(riderPath + '/route', rider)
assert.equal(stops.length, 4)
console.log('Route', stops.map(stop => stop.action))
for (const id of ids) await change(id, 'PICKED_UP', rider)
for (const offset of [0.004, 0.009]) {
  await wait(5000)
  await move(offset)
}
await wait(1500)
for (const id of ids) await change(id, 'DELIVERED', rider)
const failure = await tracking
if (failure) throw failure
console.log('Both orders delivered and tracking verified')
