import { createServer } from 'node:http'
import { catalog } from './catalog.ts'
import { commerceLayer } from './commerceLayer.ts'
import { connect } from './db.ts'
import { createHandler } from './handler.ts'
import { orders } from './orders.ts'
import { printful } from './printful.ts'

function env(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`Missing ${name} in .env`)
  return value
}

// shortcut: one merchant connected through .env, load connections from Postgres when adding the setup screen
const slug = env('CL_SLUG')
if (!/^[a-z0-9-]+$/i.test(slug)) throw new Error('CL_SLUG must be only the slug, e.g. "my-org"')
const cl = commerceLayer({ slug, clientId: env('CL_CLIENT_ID'), clientSecret: env('CL_CLIENT_SECRET') })
const pf = printful({ token: env('PRINTFUL_TOKEN'), storeId: process.env.PRINTFUL_STORE_ID })

const submissions = orders(await connect(env('DATABASE_URL')), cl, pf)

// Waits for the end of each run, so two never overlap
async function checkShipments(): Promise<void> {
  await submissions.run().catch((error) => console.error('Shipment check failed:', error.message))
  setTimeout(checkShipments, 15 * 60_000)
}
checkShipments()

const port = Number(process.env.PORT ?? 4010)
createServer(createHandler(cl, catalog(cl, pf), submissions)).listen(port, () => console.log(`API on http://localhost:${port}`))
