import { createServer } from 'node:http'
import { catalog } from './catalog.ts'
import { commerceLayer } from './commerceLayer.ts'
import { createHandler } from './handler.ts'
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

const port = Number(process.env.PORT ?? 3000)
createServer(createHandler(cl, catalog(cl, pf))).listen(port, () => console.log(`API on http://localhost:${port}`))
