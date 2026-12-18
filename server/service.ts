import { catalog } from './catalog.ts'
import { commerceLayer } from './commerceLayer.ts'
import { connect } from './db.ts'
import { createApi } from './handler.ts'
import { orders } from './orders.ts'
import { printful } from './printful.ts'

/** Starts the service from its settings, the same way under Node and in the Supabase function. */
export async function service(setting: (name: string) => string | undefined) {
  const required = (name: string): string => {
    const value = setting(name)
    if (!value) throw new Error(`Missing setting ${name}`)
    return value
  }
  // shortcut: one merchant connected through settings, load connections from Postgres when adding the setup screen
  const slug = required('CL_SLUG')
  if (!/^[a-z0-9-]+$/i.test(slug)) throw new Error('CL_SLUG must be only the slug, e.g. "my-org"')
  const cl = commerceLayer({ slug, clientId: required('CL_CLIENT_ID'), clientSecret: required('CL_CLIENT_SECRET') })
  const pf = printful({ token: required('PRINTFUL_TOKEN'), storeId: setting('PRINTFUL_STORE_ID') })
  const submissions = orders(await connect(required('DATABASE_URL')), cl, pf)
  return { submissions, api: createApi(cl, catalog(cl, pf), submissions) }
}
