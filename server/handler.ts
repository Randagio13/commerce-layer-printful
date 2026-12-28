import { Buffer } from 'node:buffer'
import { timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Catalog } from './catalog.ts'
import { type CommerceLayer, readClaims } from './commerceLayer.ts'
import type { Orders } from './orders.ts'
import { ApiError, HttpError } from './request.ts'

/**
 * The service writes with its own credentials, so a caller must prove it could do the same writes itself:
 * a token of this organization and mode, with the permissions an import needs.
 */
async function authorize(cl: CommerceLayer, header: string | undefined): Promise<void> {
  const token = /^Bearer (\S+)$/.exec(header ?? '')?.[1]
  if (!token) throw new HttpError(401, 'Missing access token')
  const info = await cl.tokenInfo(token).catch((error) => {
    if (error instanceof ApiError && error.status < 500) throw new HttpError(401, 'Invalid access token')
    throw error
  })
  // Safe to read: Commerce Layer has just accepted this token
  const claims = readClaims(token)
  if (claims.organization.slug !== cl.slug || claims.test !== (await cl.isTest())) {
    throw new HttpError(403, 'This organization or mode is not connected')
  }
  const needed = [['skus', 'create'], ['skus', 'update'], ['prices', 'create'], ['prices', 'update']] as const
  const missing = needed
    .filter(([resource, action]) => !info.permissions?.[resource]?.actions?.includes(action))
    .map((pair) => pair.join('.'))
  if (missing.length > 0) {
    throw new HttpError(403, `You need permission to create and update SKUs and prices (missing: ${missing.join(', ')})`)
  }
}

/** Commerce Layer signs the raw body with each webhook's shared secret (HMAC-SHA256, base64). */
async function signedBy(secrets: string[], body: string, signature: string | undefined): Promise<boolean> {
  if (!signature) return false
  const data = new TextEncoder().encode(body)
  for (const secret of secrets) {
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [
      'verify',
    ])
    if (await crypto.subtle.verify('HMAC', key, Buffer.from(signature, 'base64'), data)) return true
  }
  return false
}

export interface Reply {
  status: number
  body: unknown
}

/** The API without a transport, so Node and every platform serve the same routes. */
function parse(body: string): any {
  try {
    return JSON.parse(body)
  } catch {
    throw new HttpError(400, 'Not JSON')
  }
}

const sameSecret = (given: string, expected: string) =>
  given.length === expected.length && timingSafeEqual(Buffer.from(given), Buffer.from(expected))

export interface WebhookSecrets {
  /** One shared secret per Commerce Layer webhook. */
  commerceLayer?: string[]
  /** Printful does not sign its webhooks, so this secret is part of their address. */
  printful?: string
}

export function createApi(cl: CommerceLayer, catalog: Catalog, orders: Orders, secrets: WebhookSecrets = {}) {
  /** The payload is only a hint: sync reads the shipment again and acts on its current status, whatever the topic. */
  async function commerceLayerWebhook(body: string, signature: string | undefined): Promise<unknown> {
    if (!(await signedBy(secrets.commerceLayer ?? [], body, signature))) throw new HttpError(401, 'Invalid signature')
    const id = parse(body)?.data?.id
    if (typeof id !== 'string') throw new HttpError(400, 'Not a shipment')
    await orders.sync(id)
    return {}
  }

  /** Unsigned, so a forged call can at most make sync read the shipment and the Printful order again. */
  async function printfulWebhook(secret: string, body: string): Promise<unknown> {
    if (!secrets.printful || !sameSecret(secret, secrets.printful)) throw new HttpError(404, 'Not found')
    const event = parse(body)
    if (event?.type === 'product_updated') {
      const productId = event.data?.sync_product?.id
      // Not done yet: Printful retries a refused delivery, and the retry updates the next batch
      if (Number.isInteger(productId) && (await catalog.syncPrices(productId)) > 0) {
        throw new HttpError(503, 'More prices to update')
      }
      return {}
    }
    // Our orders carry the shipment ID as external_id; others in the store carry none or their own
    const shipmentId = event?.data?.order?.external_id
    if (typeof shipmentId === 'string' && /^\w+$/.test(shipmentId)) await orders.sync(shipmentId)
    return {}
  }


  async function route(method: string, url: URL): Promise<unknown> {
    const priceListId = url.searchParams.get('priceListId') || undefined
    if (method === 'GET' && url.pathname === '/api/price-lists') return catalog.listPriceLists()
    if (method === 'GET' && url.pathname === '/api/products') return catalog.listProducts()
    if (method === 'GET' && url.pathname === '/api/countries') return catalog.listCountries()

    if (method === 'GET' && url.pathname === '/api/problems') return orders.listProblems()
    if (method === 'GET' && url.pathname === '/api/unsplit-markets') return orders.unsplitMarkets()
    if (method === 'POST' && url.pathname === '/api/check') return orders.checkNow(url.searchParams.get('after') ?? '')
    const [, shipmentId, solve] = /^\/api\/problems\/(\w+)\/(retry|dismiss)$/.exec(url.pathname) ?? []
    if (method === 'POST' && shipmentId) {
      await orders[solve as 'retry' | 'dismiss'](shipmentId)
      return {}
    }

    const [, productId, action] = /^\/api\/products\/(\d+)(?:\/(.+))?$/.exec(url.pathname) ?? []
    if (productId && method === 'GET' && !action) return catalog.getProduct(Number(productId), priceListId)
    if (productId && method === 'GET' && action === 'costs') {
      const country = url.searchParams.get('country') ?? ''
      if (!/^[A-Z]{2}$/.test(country)) throw new HttpError(400, 'Choose a country')
      return catalog.getCosts(Number(productId), country)
    }
    if (productId && method === 'POST' && action === 'import') {
      if (!priceListId) throw new HttpError(400, 'Select a price list')
      const variantId = url.searchParams.get('variantId')
      const after = Number(url.searchParams.get('after') ?? 0)
      return catalog.importProduct(Number(productId), priceListId, after, variantId ? Number(variantId) : undefined)
    }
    const variantId = /^variants\/(\d+)\/link$/.exec(action ?? '')?.[1]
    if (productId && method === 'POST' && variantId) {
      await catalog.linkVariant(Number(productId), Number(variantId))
      return {}
    }
    throw new HttpError(404, 'Not found')
  }

  return async (
    method: string,
    url: URL,
    header: (name: string) => string | undefined,
    readBody: () => Promise<string>,
  ): Promise<Reply> => {
    try {
      // Webhooks: a non-2xx answer makes Commerce Layer retry, so temporary errors fall through to 5xx below
      if (method === 'POST' && url.pathname === '/api/webhooks/commercelayer') {
        return { status: 200, body: await commerceLayerWebhook(await readBody(), header('x-commercelayer-signature')) }
      }
      const printfulSecret = /^\/api\/webhooks\/printful\/([^/]+)$/.exec(url.pathname)?.[1]
      if (method === 'POST' && printfulSecret) {
        return { status: 200, body: await printfulWebhook(printfulSecret, await readBody()) }
      }
      await authorize(cl, header('authorization'))
      return { status: 200, body: await route(method, url) }
    } catch (error) {
      if (!(error instanceof HttpError)) console.error(error)
      // A 401 from Printful or from our own credentials must not look like an expired user session
      const status = error instanceof ApiError ? 502 : error instanceof HttpError ? error.status : 500
      return { status, body: { message: error instanceof HttpError ? error.message : 'Unexpected error' } }
    }
  }
}

/** For Node's http server. */
export function createHandler(...parts: Parameters<typeof createApi>) {
  const api = createApi(...parts)
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const readBody = async () => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk)
      return Buffer.concat(chunks).toString('utf8')
    }
    const header = (name: string) => [req.headers[name]].flat()[0]
    const { status, body } = await api(req.method ?? '', new URL(req.url ?? '/', 'http://localhost'), header, readBody)
    res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body))
  }
}

/** For every platform that speaks the standard `Request → Response`. */
export function createFetchHandler(...parts: Parameters<typeof createApi>) {
  const api = createApi(...parts)
  return async (request: Request, url = new URL(request.url)): Promise<Response> => {
    const header = (name: string) => request.headers.get(name) ?? undefined
    const { status, body } = await api(request.method, url, header, () => request.text())
    return Response.json(body, { status })
  }
}
