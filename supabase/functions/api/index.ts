import { createHash, timingSafeEqual } from 'node:crypto'
import { service } from '../../../server/service.ts'

// The free plan stops a function after 150 s, so a run stops starting new work well before
const RUN_MS = 100_000

const { submissions, api } = await service((name) =>
  Deno.env.get(name === 'DATABASE_URL' ? 'SUPABASE_DB_URL' : name),
)
const cronSecret = Deno.env.get('CRON_SECRET')
if (!cronSecret) throw new Error('Missing setting CRON_SECRET')

const digest = (text: string) => createHash('sha256').update(text).digest()
const isCron = (authorization: string | null) =>
  timingSafeEqual(digest(authorization ?? ''), digest(`Bearer ${cronSecret}`))

Deno.serve(async (request) => {
  const url = new URL(request.url)
  if (request.method === 'POST' && url.pathname === '/api/run') {
    if (!isCron(request.headers.get('authorization'))) {
      return Response.json({ message: 'Invalid cron secret' }, { status: 401 })
    }
    // Answers at once, so the caller does not time out, and keeps the run alive in the background
    const run = submissions
      .run(Date.now() + RUN_MS)
      .catch((error) => console.error('Shipment check failed:', error.message))
    // Missing outside a Supabase function worker, where nothing stops the run early anyway
    globalThis.EdgeRuntime?.waitUntil?.(run)
    return Response.json({}, { status: 202 })
  }
  const { status, body } = await api(request.method, url, request.headers.get('authorization') ?? undefined)
  return Response.json(body, { status })
})
