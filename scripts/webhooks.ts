// Creates the Commerce Layer and Printful webhooks for a deployment and prints the settings to store.
// Usage: node --env-file=.env scripts/webhooks.ts https://your-deployment.example
import { randomBytes } from 'node:crypto'
import { commerceLayer } from '../server/commerceLayer.ts'
import { printful } from '../server/printful.ts'

const base = process.argv[2]
if (!base?.startsWith('https://')) throw new Error('Pass the deployment address, e.g. https://printful.example.com')

const cl = commerceLayer({
  slug: process.env.CL_SLUG!,
  clientId: process.env.CL_CLIENT_ID!,
  clientSecret: process.env.CL_CLIENT_SECRET!,
})
const callbackUrl = new URL('/api/webhooks/commercelayer', base).href
const existing = await cl.list('webhooks', { callback_url_eq: callbackUrl })
const secrets: string[] = []
for (const topic of ['shipments.picking', 'shipments.cancel']) {
  const webhook =
    existing.find((item) => item.attributes.topic === topic) ??
    (await cl.create('webhooks', { name: `Printful ${topic}`, topic, callback_url: callbackUrl }))
  secrets.push(webhook.attributes.shared_secret as string)
}

// Printful keeps one address per store: reuse our secret if it is already ours, never replace someone else's
const pf = printful({ token: process.env.PRINTFUL_TOKEN!, storeId: process.env.PRINTFUL_STORE_ID })
const printfulBase = new URL('/api/webhooks/printful/', base).href
const current = await pf.webhookUrl()
if (current && !current.startsWith(printfulBase)) {
  throw new Error(`Printful already sends this store's webhooks to ${current}. Remove it in Printful first.`)
}
const printfulSecret = current?.slice(printfulBase.length) || randomBytes(32).toString('base64url')
const events = ['package_shipped', 'order_put_hold', 'order_remove_hold', 'order_failed', 'order_canceled', 'product_updated']
await pf.setWebhook(printfulBase + printfulSecret, events)

console.log(`CL_WEBHOOK_SECRETS=${secrets.join(',')}`)
console.log(`PRINTFUL_WEBHOOK_SECRET=${printfulSecret}`)
