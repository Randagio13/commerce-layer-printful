import { catalog } from './catalog.ts'
import { commerceLayer } from './commerceLayer.ts'
import { createFetchHandler, createHandler } from './handler.ts'
import { orders } from './orders.ts'
import { printful } from './printful.ts'

/** Builds the server from its settings. One deployment serves one merchant. */
export function service(setting: (name: string) => string | undefined) {
  const required = (name: string): string => {
    const value = setting(name)
    if (!value) throw new Error(`Missing setting ${name}`)
    return value
  }
  const slug = required('CL_SLUG')
  if (!/^[a-z0-9-]+$/i.test(slug)) throw new Error('CL_SLUG must be only the slug, e.g. "my-org"')
  const cl = commerceLayer({ slug, clientId: required('CL_CLIENT_ID'), clientSecret: required('CL_CLIENT_SECRET') })
  const pf = printful({ token: required('PRINTFUL_TOKEN'), storeId: setting('PRINTFUL_STORE_ID') })
  const secrets = {
    commerceLayer: (setting('CL_WEBHOOK_SECRETS') ?? '').split(',').filter(Boolean),
    printful: setting('PRINTFUL_WEBHOOK_SECRET'),
  }
  const parts = [cl, catalog(cl, pf), orders(cl, pf), secrets] as const
  return { node: createHandler(...parts), fetch: createFetchHandler(...parts) }
}
