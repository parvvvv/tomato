import type { Query } from './actors.ts'

export async function dispatchBatch(query: Query) {
  const result = await query(`
    SELECT dispatch_batch() AS processed,
      EXISTS (SELECT 1 FROM orders WHERE status = 'READY' AND rider_id IS NULL) AS waiting
  `, [])
  return result.rows[0]
}

export function dispatchWorker(query: Query) {
  let timer: NodeJS.Timeout | undefined
  let running = false
  let requested = false
  let stopped = false

  function schedule(delay: number) {
    clearTimeout(timer)
    if (!stopped) timer = setTimeout(run, delay)
  }

  async function run() {
    running = true
    requested = false
    let delay = 1000
    try {
      const batch = await dispatchBatch(query)
      if (batch.processed === 16) delay = 0
      else if (batch.waiting) delay = 400
      else delay = 30000
    } catch (error) {
      console.error('Dispatch retry', (error as Error).message)
    } finally {
      running = false
      schedule(requested ? 0 : delay)
    }
  }

  return {
    wake() {
      if (running) requested = true
      else schedule(0)
    },
    stop() {
      stopped = true
      clearTimeout(timer)
    }
  }
}
