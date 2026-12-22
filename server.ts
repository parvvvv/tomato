import { readFile } from 'node:fs/promises'
import { Pool } from 'pg'
import { buildApp } from './src/app.ts'

const { DATABASE_URL, JWT_SECRET, ENABLE_EVAL, PORT } = process.env
if (!DATABASE_URL) throw new Error('Set DATABASE_URL to your cloud PostgreSQL URL')
const pool = new Pool({ connectionString: DATABASE_URL, max: 5, connectionTimeoutMillis: 10000 })
const webhookSecret = process.env.WEBHOOK_SECRET
if (!webhookSecret) throw new Error('WEBHOOK_SECRET is required')
const app = await buildApp((sql, values) => pool.query(sql, values), JWT_SECRET ?? '', ENABLE_EVAL === 'true', webhookSecret)
for (const file of ['001.sql', '002.sql']) {
  const migration = await readFile(new URL('./migrations/' + file, import.meta.url), 'utf8')
  await pool.query(migration)
}

app.addHook('onClose', async () => pool.end())
process.once('SIGTERM', () => app.close())
process.once('SIGINT', () => app.close())
const address = await app.listen({
  host: process.argv.includes('--dev') ? '127.0.0.1' : '0.0.0.0',
  port: Number(PORT ?? 3000)
})
console.log(`Tomato API: ${address}/docs`)
