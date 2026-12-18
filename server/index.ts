import { createServer } from 'node:http'
import { service } from './service.ts'

const { submissions, api } = await service((name) => process.env[name])

// Waits for the end of each run, so two never overlap
async function checkShipments(): Promise<void> {
  await submissions.run().catch((error) => console.error('Shipment check failed:', error.message))
  setTimeout(checkShipments, 15 * 60_000)
}
checkShipments()

const port = Number(process.env.PORT ?? 4010)
createServer(async (req, res) => {
  const { status, body } = await api(req.method ?? '', new URL(req.url ?? '/', 'http://localhost'), req.headers.authorization)
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body))
}).listen(port, () => console.log(`API on http://localhost:${port}`))
