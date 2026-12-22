import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { Client } from 'pg'
import { buildApp } from '../src/app.ts'

const secret = randomBytes(32).toString('hex')
const url = '/api/eval/actors'
const payload = { riders: 2, restaurants: 1, customers: 1, near: { lat: 28.6, lng: 77.2 }, rider_capacity: 2 }

test('roles, documentation and evaluation access', async t => {
  const app = await buildApp(async () => ({ rows: [] }), secret, false)
  t.after(() => app.close())
  assert.equal((await app.inject({ method: 'POST', url, payload })).statusCode, 404)
  assert.equal((await app.inject('/api/me')).statusCode, 401)
  assert.equal((await app.inject('/docs/json')).statusCode, 200)
  for (const role of ['rider', 'customer', 'restaurant', 'admin']) {
    const token = app.jwt.sign({ sub: 'example', role })
    const headers = { authorization: 'Bearer ' + token }
    const me = await app.inject({ url: '/api/me', headers })
    assert.deepEqual(me.json(), { id: 'example', role })
    const admin = await app.inject({ url: '/api/admin/health', headers })
    assert.equal(admin.statusCode, role === 'admin' ? 200 : 403)
  }
})

test('invalid coordinates and unexpected roles fail before storage', async t => {
  const app = await buildApp(async () => assert.fail('unexpected query'), secret, true)
  t.after(() => app.close())
  for (const extra of [{ near: { lat: 91, lng: 0 } }, { role: 'admin' }, { riders: -1 }]) {
    const result = await app.inject({ method: 'POST', url, payload: { ...payload, ...extra } })
    assert.equal(result.statusCode, 400)
    assert.ok(result.json().error.requestId)
  }
})

test('cloud actor creation and restaurant proximity', async t => {
  assert.ok(process.env.DATABASE_URL, 'Set DATABASE_URL for the Neon integration test')
  const db = new Client({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 10000 })
  await db.connect()
  t.after(() => db.end())
  await db.query('CREATE EXTENSION IF NOT EXISTS postgis')
  await db.query('BEGIN')
  try {
    const schema = 'test_' + randomBytes(8).toString('hex')
    await db.query('CREATE SCHEMA ' + schema)
    await db.query('SET LOCAL search_path TO ' + schema + ', public')
    await db.query(await readFile('migrations/001.sql', 'utf8'))
    const app = await buildApp((sql, values) => db.query(sql, values), secret, true)
    t.after(() => app.close())
    const result = await app.inject({ method: 'POST', url, payload })
    assert.equal(result.statusCode, 200)
    const { riders, restaurants, customers } = result.json()
    assert.deepEqual(riders.map((r: { capacity: number }) => r.capacity), [2, 2])
    assert.equal(restaurants.length, 1)
    assert.equal(customers.length, 1)
    const headers = { authorization: 'Bearer ' + riders[0].token }
    const me = await app.inject({ url: '/api/me', headers })
    assert.deepEqual(me.json(), { id: riders[0].id, role: 'rider' })
    const nearby = await db.query('SELECT id FROM actors WHERE ST_DWithin(pickup, ST_MakePoint(77.2, 28.6)::geography, 10)')
    assert.deepEqual(nearby.rows, [{ id: restaurants[0].id }])
  } finally {
    await db.query('ROLLBACK')
  }
})
