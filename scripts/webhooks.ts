// Creates the Commerce Layer webhooks for a deployment and prints the setting to store with its secrets.
// Usage: node --env-file=.env scripts/webhooks.ts https://your-deployment.example
import { commerceLayer } from '../server/commerceLayer.ts'

const base = process.argv[2]
if (!base?.startsWith('https://')) throw new Error('Pass the deployment address, e.g. https://printful.example.com')
const callbackUrl = new URL('/api/webhooks/commercelayer', base).href
const cl = commerceLayer({
  slug: process.env.CL_SLUG!,
  clientId: process.env.CL_CLIENT_ID!,
  clientSecret: process.env.CL_CLIENT_SECRET!,
})

const existing = await cl.list('webhooks', { callback_url_eq: callbackUrl })
const secrets: string[] = []
for (const topic of ['shipments.picking', 'shipments.cancel']) {
  const webhook =
    existing.find((item) => item.attributes.topic === topic) ??
    (await cl.create('webhooks', { name: `Printful ${topic}`, topic, callback_url: callbackUrl }))
  secrets.push(webhook.attributes.shared_secret as string)
}
console.log(`CL_WEBHOOK_SECRETS=${secrets.join(',')}`)
