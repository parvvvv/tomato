import assert from 'node:assert/strict'
import { randomUUID, createHmac } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'

const demo = process.argv.includes('--demo')
const orderCount = demo ? 1 : 2
const structured = process.argv.includes('--json')

function report(kind, message, data = {}) {
  if (structured) console.log(JSON.stringify({ kind, message, ...data }))
  else console.log(message)
}
const base = process.env.TOMATO_API ?? 'https://tomato-parvvvv.onrender.com/api'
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
  customers: orderCount, restaurants: 1, riders: 1, rider_capacity: 2, near
})
if (demo) report('setup', 'Created a test customer, restaurant, and rider.')

const riderPath = '/riders/' + rider.id
const move = offset => call(riderPath + '/location', rider, { ...near, lat: near.lat + offset })
const change = (id, status, actor) => call('/orders/' + id + '/status', actor, { status })

async function prepare(customer, index) {
  const order = await call('/orders', customer, {
    restaurant_id: kitchen.id, items: [{ name: 'Pizza', price: 15000, quantity: demo ? 1 : 2 }],
    delivery: { ...near, lat: near.lat + 0.01 + index * 0.001 }
  }, { 'Idempotency-Key': randomUUID() })
  if (demo) report('order', 'Order placed · ₹' + order.total / 100, { orderId: order.id })
  const event = { id: randomUUID(), type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } }
  const time = Math.floor(Date.now() / 1000)
  const digest = createHmac('sha256', secret).update(time + '.' + JSON.stringify(event)).digest('hex')
  await call('/payments/webhook', null, event, { 'X-Signature': 't=' + time + ',v1=' + digest })
  if (demo) report('payment', 'Signed mock payment accepted.')
  await change(order.id, 'ACCEPTED', kitchen)
  if (demo) report('kitchen', 'Restaurant accepted the paid order.')
  return order.id
}

async function ask(id, question, expectedStatus) {
  const result = await call('/support/ask', customers[0], { order_id: id, question })
  assert.equal(result.order.status, expectedStatus)
  if (!structured) console.log('Customer asks ·', question)
  report('support', 'Support [' + result.source + ' → ' + result.tool + '] · ' + result.answer, {
    question, answer: result.answer, tool: result.tool, source: result.source
  })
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
      const location = snapshot.location
        ? snapshot.location.lat.toFixed(4) + ', ' + snapshot.location.lng.toFixed(4)
        : 'no recent rider location'
      const eta = snapshot.eta_seconds === null ? 'ETA pending' : 'ETA ' + snapshot.eta_seconds + 's'
      report('tracking', 'Live tracking · ' + snapshot.status + ' · ' + location + ' · ' + eta, {
        status: snapshot.status, location: snapshot.location, eta: snapshot.eta_seconds
      })
    }
  }
  assert.equal(updates.at(-1).status, 'DELIVERED')
  const moving = updates.filter(row => row.status === 'PICKED_UP')
  assert.ok(moving.length >= 2 && moving.at(-1).eta_seconds < moving[0].eta_seconds)
}

const ids = await Promise.all(customers.map(prepare))
if (!demo) await move(0)
const tracking = watch(ids[0]).catch(error => error)
await Promise.all(ids.map(id => change(id, 'READY', kitchen)))
if (demo) {
  report('ready', 'Pizza ready. It is in the dispatch queue.')
  await ask(ids[0], 'Why is my pizza late?', 'READY')
  await move(0)
  report('rider', 'Rider is online near the restaurant.')
}
for (let attempt = 0; attempt < 20; attempt++) {
  const response = await call(riderPath + '/offers', rider)
  const offers = response.offers.filter(offer => ids.includes(offer.order_id))
  if (offers.length === orderCount) {
    for (const offer of offers) {
      if (demo) report('offered', 'Dispatch sent an offer to the rider.')
      await call(riderPath + '/offers/' + offer.offer_id + '/accept', rider, {})
      if (demo) report('assigned', 'Rider accepted the offer.')
    }
    break
  }
  await wait(500)
}
const { stops } = await call(riderPath + '/route', rider)
assert.equal(stops.length, orderCount * 2, 'Expected the rider to have a route for every order')
report('route', 'Route · ' + stops.map(stop => stop.action).join(' → '))
for (const id of ids) await change(id, 'PICKED_UP', rider)
if (demo) await ask(ids[0], 'Where is my order?', 'PICKED_UP')
for (const offset of [0.004, 0.009]) {
  await wait(5000)
  await move(offset)
}
await wait(1500)
for (const id of ids) await change(id, 'DELIVERED', rider)
const failure = await tracking
if (failure) throw failure
if (demo) await ask(ids[0], 'Where is my order?', 'DELIVERED')
report('complete', demo ? 'Pizza delivered and live tracking verified' : 'Both orders delivered and tracking verified')
