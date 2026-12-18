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
  const needed = [['skus', 'create'], ['skus', 'update'], ['prices', 'create']] as const
  const missing = needed
    .filter(([resource, action]) => !info.permissions?.[resource]?.actions?.includes(action))
    .map((pair) => pair.join('.'))
  if (missing.length > 0) {
    throw new HttpError(403, `You need permission to create and update SKUs and prices (missing: ${missing.join(', ')})`)
  }
}

export interface Reply {
  status: number
  body: unknown
}

/** The API without a transport, so Node and every platform serve the same routes. */
export function createApi(cl: CommerceLayer, catalog: Catalog, orders: Orders) {
  async function route(method: string, url: URL): Promise<unknown> {
    const priceListId = url.searchParams.get('priceListId') || undefined
    if (method === 'GET' && url.pathname === '/api/price-lists') return catalog.listPriceLists()
    if (method === 'GET' && url.pathname === '/api/products') return catalog.listProducts()

    if (method === 'GET' && url.pathname === '/api/problems') return orders.listProblems()
    if (method === 'POST' && url.pathname === '/api/check') return orders.checkNow(url.searchParams.get('after') ?? '')
    const [, shipmentId, solve] = /^\/api\/problems\/(\w+)\/(retry|dismiss)$/.exec(url.pathname) ?? []
    if (method === 'POST' && shipmentId) {
      await orders[solve as 'retry' | 'dismiss'](shipmentId)
      return {}
    }

    const [, productId, action] = /^\/api\/products\/(\d+)(?:\/(.+))?$/.exec(url.pathname) ?? []
    if (productId && method === 'GET' && !action) return catalog.getProduct(Number(productId), priceListId)
    if (productId && method === 'POST' && action === 'import') {
      if (!priceListId) throw new HttpError(400, 'Select a price list')
      return catalog.importProduct(Number(productId), priceListId, Number(url.searchParams.get('after') ?? 0))
    }
    const variantId = /^variants\/(\d+)\/link$/.exec(action ?? '')?.[1]
    if (productId && method === 'POST' && variantId) {
      await catalog.linkVariant(Number(productId), Number(variantId))
      return {}
    }
    throw new HttpError(404, 'Not found')
  }

  return async (method: string, url: URL, authorization: string | undefined): Promise<Reply> => {
    try {
      await authorize(cl, authorization)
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
export function createHandler(cl: CommerceLayer, catalog: Catalog, orders: Orders) {
  const api = createApi(cl, catalog, orders)
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const { status, body } = await api(req.method ?? '', new URL(req.url ?? '/', 'http://localhost'), req.headers.authorization)
    res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body))
  }
}

/** For every platform that speaks the standard `Request → Response`. */
export function createFetchHandler(cl: CommerceLayer, catalog: Catalog, orders: Orders) {
  const api = createApi(cl, catalog, orders)
  return async (request: Request, url = new URL(request.url)): Promise<Response> => {
    const { status, body } = await api(request.method, url, request.headers.get('authorization') ?? undefined)
    return Response.json(body, { status })
  }
}
