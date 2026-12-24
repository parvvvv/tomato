import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type { TestContext } from 'node:test'
import { Pool } from 'pg'

export async function cloudDatabase(t: TestContext) {
  assert.ok(process.env.DATABASE_URL)
  const schema = 'tomato_test_' + randomBytes(10).toString('hex')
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
  for (const file of ['001.sql', '002.sql', '003.sql', '004.sql']) {
    await query(await readFile('migrations/' + file, 'utf8'))
  }
  return query
}
