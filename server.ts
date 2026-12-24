import { readFile } from 'node:fs/promises'
import { Pool } from 'pg'
import { dispatchWorker } from './src/dispatch.ts'
import type { Query } from './src/actors.ts'
import { geminiRouter } from './src/gemini.ts'
import { registerDemoPage } from './src/demo.ts'
import { buildApp } from './src/app.ts'

const { DATABASE_URL, JWT_SECRET, ENABLE_EVAL, PORT } = process.env
if (!DATABASE_URL) throw new Error('Set DATABASE_URL to your cloud PostgreSQL URL')
const pool = new Pool({ connectionString: DATABASE_URL, max: 5, connectionTimeoutMillis: 10000 })
const webhookSecret = process.env.WEBHOOK_SECRET
if (!webhookSecret) throw new Error('WEBHOOK_SECRET is required')
const query: Query = (sql, values) => pool.query(sql, values)
const worker = dispatchWorker(query)
const dev = process.argv.includes('--dev')
const { GEMINI_API_KEY, GEMINI_MODEL, RENDER_EXTERNAL_URL } = process.env
const demoOrigin = dev ? undefined : RENDER_EXTERNAL_URL
const demoEnabled = dev || Boolean(demoOrigin && ENABLE_EVAL === 'true')
const supportRouter = GEMINI_API_KEY
  ? geminiRouter(GEMINI_API_KEY, GEMINI_MODEL, fetch, demoEnabled ? 6500 : 2500)
  : undefined
const app = await buildApp(query, JWT_SECRET ?? '', ENABLE_EVAL === 'true', webhookSecret, worker.wake, supportRouter)
if (demoEnabled) registerDemoPage(app, ENABLE_EVAL === 'true', demoOrigin)
for (const file of ['001.sql', '002.sql', '003.sql', '004.sql']) {
  const migration = await readFile(new URL('./migrations/' + file, import.meta.url), 'utf8')
  await pool.query(migration)
}

worker.wake()
app.addHook('onClose', async () => {
  worker.stop()
  await pool.end()
})
process.once('SIGTERM', () => app.close())
process.once('SIGINT', () => app.close())
const address = await app.listen({
  host: dev ? '127.0.0.1' : '0.0.0.0',
  port: Number(PORT ?? 3000)
})
console.log(`Tomato API: ${address}/docs`)
if (demoEnabled) console.log(`Pizza demo: ${demoOrigin ?? address}/demo`)
