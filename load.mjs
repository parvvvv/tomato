import assert from 'node:assert/strict'
import { randomUUID, createHmac } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'

const count = Number(process.argv[2] ?? 200)
const spread = Number(process.argv[3] ?? (count === 300 ? 110 : 60))
const base = process.env.TOMATO_API ?? 'https://tomato-parvvvv.onrender.com/api'
const key = process.env.WEBHOOK_SECRET
assert.ok(Number.isInteger(count) && count >= 1 && count <= 1000 && spread > 0)
assert.ok(key, 'Set WEBHOOK_SECRET in the environment')

async function call(path, actor, body, headers = {}) {
  if (actor) headers.authorization = 'Bearer ' + actor.token
  if (body !== undefined) headers['content-type'] = 'application/json'
  const response = await fetch(base + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers, body: JSON.stringify(body), signal: AbortSignal.timeout(15000)
  })
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error(path + ' returned ' + response.status)
  }
  return response.json()
}

const near = { lat: 23 + Math.random() * 5, lng: 71 + Math.random() * 8 }
const { riders, restaurants, customers } = await call('/eval/actors', null, {
  riders: 100, restaurants: 10, customers: count, near, rider_capacity: 2
})
const pending = new Map()
const accepted = new Map()
const delivered = new Set()
const waits = []
let peak = 0
let pings = 0
let stopped = false
let failure
const start = Date.now()
const clock = () => Date.now() - start
const update = (id, actor, status) => call('/orders/' + id + '/status', actor, { status })

async function prepare(customer, index) {
  await wait(Math.max(0, index * spread * 1000 / count - clock()))
  if (stopped) return
  const restaurant = restaurants[index % restaurants.length]
  const order = await call('/orders', customer, {
    restaurant_id: restaurant.id,
    items: [{ name: 'Pizza', quantity: 1, price: 15000 }],
    delivery: { lat: near.lat + 0.01, lng: near.lng + (index % 8) * 0.0005 }
  }, { 'Idempotency-Key': randomUUID() })
  const event = { id: randomUUID(), type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } }
  const t = Math.floor(Date.now() / 1000)
  const mac = createHmac('sha256', key).update(t + '.' + JSON.stringify(event)).digest('hex')
  await call('/payments/webhook', null, event, { 'X-Signature': 't=' + t + ',v1=' + mac })
  await update(order.id, restaurant, 'ACCEPTED')
  pending.set(order.id, Date.now())
  await update(order.id, restaurant, 'READY')
}

async function ride(rider, index) {
  // Spread GPS and offer polls across the fleet instead of sending 100 at once.
  await wait(index * 25)
  const path = '/riders/' + rider.id
  const carrying = new Map()
  let nextPing = Date.now()
  let nextOfferPoll = nextPing
  let seq = 0
  while (!stopped) {
    const now = Date.now()
    if (now >= nextPing) {
      seq++
      await call(path + '/location', rider, {
        lat: near.lat + 0.002 * Math.sin(index + seq / 5),
        lng: near.lng + 0.002 * Math.cos(index + seq / 5), seq
      })
      pings++
      nextPing = now + 5000
    }
    for (const [id, due] of carrying) {
      if (due > now) continue
      await update(id, rider, 'DELIVERED')
      carrying.delete(id)
      delivered.add(id)
    }
    if (now >= nextOfferPoll) {
      nextOfferPoll = now + 2000
      const { offers } = await call(path + '/offers', rider)
      for (const offer of offers) {
        const { order_id: id, offer_id: ticket } = offer
        if (!pending.has(id)) continue
        await call(path + '/offers/' + ticket + '/accept', rider, {})
        assert.ok(!accepted.has(id), 'Duplicate acceptance for ' + id)
        accepted.set(id, rider.id)
        waits.push(Date.now() - pending.get(id))
        carrying.set(id, Date.now() + 8000)
        peak = Math.max(peak, carrying.size)
        assert.ok(carrying.size <= rider.capacity, 'Rider capacity exceeded')
        await update(id, rider, 'PICKED_UP')
      }
    }
    await wait(Math.max(0, Math.min(nextPing, nextOfferPoll) - Date.now()))
  }
}

async function monitor(job) {
  try {
    await job
  } catch (error) {
    failure ??= error
    stopped = true
  }
}

const fleet = riders.map((rider, index) => monitor(ride(rider, index)))
const creation = Promise.all(customers.map((customer, index) => monitor(prepare(customer, index))))
const deadline = start + spread * 1000 + 70000
while (!stopped && delivered.size < count && Date.now() < deadline) await wait(1000)
stopped = true
await Promise.all([creation, ...fleet])
if (failure) throw failure
assert.equal(delivered.size, count, 'Run ended before all orders were delivered')
assert.equal(accepted.size, count)
waits.sort((a, b) => a - b)
console.log(JSON.stringify({
  riders: riders.length, submitted: pending.size, accepted: accepted.size, delivered: delivered.size,
  pings, peak_orders_per_rider: peak, elapsed_seconds: Math.round(clock() / 1000),
  ready_request_to_accept_ms_p95: waits[Math.ceil(waits.length * 0.95) - 1]
}))
