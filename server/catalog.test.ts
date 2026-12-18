import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, mock, test } from 'node:test'
import { catalog } from './catalog.ts'
import { commerceLayer, type Resource } from './commerceLayer.ts'
import { createHandler } from './handler.ts'
import type { Orders } from './orders.ts'
import { printful } from './printful.ts'

// In-memory Commerce Layer and Printful behind a fake fetch
type Stored = Resource & { relationships: Record<string, { data: { type: string; id: string } }> }
let db: Stored[]
let variants: Array<Record<string, unknown>>
let rateLimitNext: boolean
let refuseCode: string | undefined
let estimates: number[] = []
let refuseEstimate: number | undefined
let tokenPermissions: Record<string, { actions: string[] }>
const realFetch = globalThis.fetch

const jwt = (slug = 'demo', isTest = true) =>
  `x.${Buffer.from(JSON.stringify({ organization: { slug }, test: isTest, exp: Date.now() / 1000 + 7200 })).toString('base64url')}.${slug}`
const json = (body: unknown, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers })
const ofType = (type: string) => db.filter((item) => item.type === type)
const bySku = (code: string) => ofType('skus').find(({ attributes }) => attributes.code === code)!

function matches(item: Stored, filter: string, value: string): boolean {
  if (filter === 'metadata_jcont') {
    return Object.entries(JSON.parse(value)).every(([key, expected]) => item.attributes.metadata?.[key] === expected)
  }
  if (filter === 'price_list_id_eq') return item.relationships.price_list?.data.id === value
  if (filter === 'shipping_category_code_eq') {
    const category = db.find(({ id }) => id === item.relationships.shipping_category?.data.id)
    return category?.attributes.code === value
  }
  const [, field, operator] = /^(.+)_(in|eq)$/.exec(filter)!
  return (operator === 'in' ? value.split(',') : [value]).includes(item.attributes[field!])
}

async function fakeFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = new URL(String(input))
  if (url.hostname === 'localhost') return realFetch(input, init)
  if (url.hostname === 'auth.commercelayer.io') return json({ access_token: jwt() })
  if (url.hostname === 'api.printful.com') {
    if (url.pathname === '/countries') {
      return json({ result: [{ code: 'IT', name: 'Italy', states: null }, { code: 'US', name: 'United States', states: [] }] })
    }
    if (url.pathname === '/products/71') {
      return json({ result: { variants: [{ id: 4141, price: '10.46' }, { id: 4142, price: '12.46' }] } })
    }
    if (url.pathname === '/orders/estimate-costs') {
      const { recipient, items } = JSON.parse(String(init!.body))
      estimates.push(items[0].sync_variant_id)
      if (items[0].sync_variant_id === refuseEstimate) return json({ error: { message: 'Not available there' } }, 400)
      const subtotal = variants.find(({ id }) => id === items[0].sync_variant_id)!.variant_id === 4142 ? 19 : 17
      const shipping = recipient.country_code === 'IT' ? 4.5 : 9
      // VAT of 20% on everything, the one-time digitization included
      const vat = (subtotal + shipping + 1) * 0.2
      return json({ result: { costs: { subtotal, shipping, digitization: 1, vat, tax: 0, total: (subtotal + shipping + 1) * 1.2 } } })
    }
    if (url.pathname === '/store/products') {
      const products = [7, 8].map((id) => ({ id, name: `Product ${id}`, variants: variants.length, thumbnail_url: null }))
      return json({ result: products, paging: { total: products.length } })
    }
    return json({ result: { sync_product: { id: 7, name: 'Tee' }, sync_variants: variants } })
  }
  if (url.pathname === '/oauth/tokeninfo') {
    const token = new Headers(init?.headers).get('authorization')
    return token === 'Bearer bad' ? json({}, 401) : json({ permissions: tokenPermissions })
  }

  const [, , type, id] = url.pathname.split('/')
  if (!init?.method || init.method === 'GET') {
    if (id) return json({ data: db.find((item) => item.id === id) })
    const filters = [...url.searchParams].flatMap(([key, value]) => {
      const name = /^filter\[q\]\[(.+)\]$/.exec(key)?.[1]
      return name ? [[name, value] as const] : []
    })
    const found = ofType(type!).filter((item) => filters.every(([name, value]) => matches(item, name, value)))
    const size = Number(url.searchParams.get('page[size]'))
    const start = (Number(url.searchParams.get('page[number]')) - 1) * size
    return json({ data: found.slice(start, start + size), meta: { page_count: Math.ceil(found.length / size) } })
  }
  if (rateLimitNext) {
    rateLimitNext = false
    return json({}, 429, { 'Retry-After': '0.01' })
  }
  const { data } = JSON.parse(String(init.body))
  if (init.method === 'PATCH') {
    const item = db.find((candidate) => candidate.id === id)!
    Object.assign(item.attributes, data.attributes)
    Object.assign(item.relationships, data.relationships)
    return json({ data: item })
  }
  if (type === 'skus' && (bySku(data.attributes.code) || data.attributes.code === refuseCode)) {
    return json({ errors: [{ detail: 'code is not valid' }] }, 422)
  }
  if (type === 'prices') {
    data.attributes.sku_code = db.find((item) => item.id === data.relationships.sku.data.id)!.attributes.code
    data.attributes.currency_code = db.find((item) => item.id === data.relationships.price_list.data.id)!.attributes.currency_code
  }
  const item = { ...data, id: `${type}-${db.length}` }
  db.push(item)
  return json({ data: item }, 201)
}

const variant = (id: number, overrides = {}) => ({
  id,
  variant_id: 4141,
  product: { product_id: 71 },
  name: `Tee / ${id}`,
  sku: `TEE-${id}`,
  retail_price: '35.50',
  currency: 'EUR',
  synced: true,
  is_ignored: false,
  files: [
    { type: 'default', preview_url: 'https://printful.test/artwork.png' },
    { type: 'preview', preview_url: `https://printful.test/mockup-${id}.png` },
  ],
  ...overrides,
})
const existingSku = (code: string, metadata = {}) =>
  db.push({ id: `existing-${code}`, type: 'skus', attributes: { code, metadata }, relationships: {} })

function setup() {
  const cl = commerceLayer({ slug: 'demo', clientId: 'id', clientSecret: 'secret' })
  const products = catalog(cl, printful({ token: 'token' }))
  return { cl, products }
}

beforeEach(() => {
  db = [
    { id: 'eur', type: 'price_lists', attributes: { name: 'EU', currency_code: 'EUR' }, relationships: {} },
    { id: 'jpy', type: 'price_lists', attributes: { name: 'JP', currency_code: 'JPY' }, relationships: {} },
  ]
  variants = [variant(1), variant(2)]
  rateLimitNext = false
  refuseCode = undefined
  estimates = []
  refuseEstimate = undefined
  tokenPermissions = { skus: { actions: ['create', 'update'] }, prices: { actions: ['create', 'update'] } }
  mock.method(globalThis, 'fetch', fakeFetch)
})
afterEach(() => mock.restoreAll())

test('imports variants as untracked SKUs in the Printful category, with prices', async () => {
  const result = await setup().products.importProduct(7, 'eur')

  assert.deepEqual(result.errors, [])
  assert.deepEqual(result.variants.map(({ status, priceStatus }) => [status, priceStatus]), [
    ['linked', 'set'],
    ['linked', 'set'],
  ])
  const sku = bySku('TEE-1')
  assert.equal(sku.attributes.do_not_track, true)
  assert.equal(sku.attributes.image_url, 'https://printful.test/mockup-1.png')
  assert.deepEqual(sku.attributes.metadata, { printful_variant_id: 1, printful_product_id: 7 })
  assert.equal(sku.relationships.shipping_category?.data.id, ofType('shipping_categories')[0]?.id)
  assert.equal(ofType('prices')[0]?.attributes.amount_cents, 3550)
  // The mark of a price the app keeps in step with Printful
  assert.deepEqual(ofType('prices')[0]?.attributes.metadata, { printful_product_id: 7, printful_variant_id: 1 })
})

test('a single variant can be imported on its own', async () => {
  const result = await setup().products.importProduct(7, 'eur', 0, 2)

  assert.deepEqual(result.errors, [])
  assert.equal(result.next, null)
  assert.deepEqual(result.variants.map(({ status }) => status), ['new', 'linked'])
  assert.deepEqual(ofType('skus').map(({ attributes }) => attributes.code), ['TEE-2'])
  assert.equal(ofType('prices').length, 1)
})

test('the catalog says how many variants of each product are imported', async () => {
  const { products } = setup()
  await products.importProduct(7, 'eur', 0, 1)
  existingSku('ELSEWHERE', { printful_product_id: 8 })

  assert.deepEqual(
    (await products.listProducts()).map(({ id, variants, imported }) => [id, variants, imported]),
    [
      [7, 2, 1],
      // A SKU outside the Printful shipping category is not fulfilled by Printful
      [8, 2, 0],
    ],
  )
})

test('cost is one Printful estimate per group of variants that cost the same, shipped to the country', async () => {
  variants = [variant(1), variant(2), variant(3, { variant_id: 4142 }), variant(4, { files: [] })]
  const { products } = setup()

  const costs = await products.getCosts(7, 'IT')
  // 1 and 2 share catalog price and print files; 3 is a bigger size; 4 prints nothing
  assert.deepEqual(estimates.sort(), [1, 3, 4])
  assert.deepEqual(costs, [
    // Production, shipping and tax of one item; the one-time digitization apart, with its own tax
    { variantId: 1, cost: 25.8, oneTime: 1.2 },
    { variantId: 2, cost: 25.8, oneTime: 1.2 },
    { variantId: 3, cost: 28.2, oneTime: 1.2 },
    { variantId: 4, cost: 25.8, oneTime: 1.2 },
  ])
  assert.equal((await products.getCosts(7, 'CH'))[0]?.cost, 31.2)
})

test('a variant Printful cannot estimate has no cost, and the others still do', async () => {
  variants = [variant(1), variant(3, { variant_id: 4142 })]
  refuseEstimate = 3
  const costs = await setup().products.getCosts(7, 'IT')
  assert.deepEqual(costs.map(({ variantId, cost }) => [variantId, cost]), [[1, 25.8], [3, null]])
})

test('countries are those Printful estimates without a state', async () => {
  assert.deepEqual(await setup().products.listCountries(), [{ code: 'IT', name: 'Italy' }])
})

test('a large product is imported in batches of ten, and a refused variant does not loop', async () => {
  variants = Array.from({ length: 13 }, (_, index) => variant(index + 1))
  refuseCode = 'TEE-3'
  const { products } = setup()

  const calls = (globalThis.fetch as unknown as { mock: { callCount(): number } }).mock
  const first = await products.importProduct(7, 'eur')
  assert.ok(calls.callCount() < 40, `${calls.callCount()} external calls in one batch`)
  assert.equal(first.next, 10)
  assert.equal(ofType('skus').length, 9)
  assert.deepEqual(first.errors.map(({ variantId }) => variantId), [3])

  const last = await products.importProduct(7, 'eur', first.next!)
  assert.equal(last.next, null)
  assert.equal(ofType('skus').length, 12)
  assert.equal(ofType('prices').length, 12)
})

test('a second import changes nothing while prices match Printful', async () => {
  const { products } = setup()
  await products.importProduct(7, 'eur')
  const before = structuredClone(db)

  await products.importProduct(7, 'eur')
  assert.deepEqual(db, before)
})

test('a price that differs from Printful shows as outdated, and the import brings it in step', async () => {
  const { products } = setup()
  await products.importProduct(7, 'eur')
  const price = ofType('prices')[0]!
  // Set before this version or by hand: the import takes it over
  price.attributes.metadata = {}
  variants[0]!.retail_price = '50.00'

  const product = await products.getProduct(7, 'eur')
  assert.deepEqual(product.variants.map(({ priceStatus }) => priceStatus), ['outdated', 'set'])

  await products.importProduct(7, 'eur', 0, 1)
  assert.equal(price.attributes.amount_cents, 5000)
  assert.deepEqual(price.attributes.metadata, { printful_product_id: 7, printful_variant_id: 1 })
})

test('a Printful product update changes only the prices the app keeps', async () => {
  const { products } = setup()
  await products.importProduct(7, 'eur')
  db.push({ id: 'wholesale', type: 'price_lists', attributes: { name: 'Wholesale', currency_code: 'EUR' }, relationships: {} })
  const handSet = {
    id: 'hand-set',
    type: 'prices',
    attributes: { amount_cents: 2000, sku_code: 'TEE-1', currency_code: 'EUR' },
    relationships: { price_list: { data: { type: 'price_lists', id: 'wholesale' } } },
  }
  db.push(handSet)
  variants[0]!.retail_price = '50.00'

  assert.equal(await products.syncPrices(7), 0)
  assert.deepEqual(ofType('prices').map(({ id, attributes }) => [id, attributes.amount_cents]), [
    ['prices-4', 5000],
    ['prices-6', 3550],
    ['hand-set', 2000],
  ])
  // Another product of the store, never imported: nothing to read or write
  const before = structuredClone(db)
  assert.equal(await products.syncPrices(8), 0)
  assert.deepEqual(db, before)
})

test('a large product update changes its prices in batches that fit one request', async () => {
  variants = Array.from({ length: 45 }, (_, index) => variant(index + 1))
  const { products } = setup()
  for (let after: number | null = 0; after !== null; ) after = (await products.importProduct(7, 'eur', after)).next
  for (const item of variants) item.retail_price = '40.00'

  const calls = (globalThis.fetch as unknown as { mock: { callCount(): number } }).mock
  const before = calls.callCount()
  assert.equal(await products.syncPrices(7), 15)
  assert.ok(calls.callCount() - before < 45, `${calls.callCount() - before} external calls in one batch`)
  assert.equal(await products.syncPrices(7), 0)
  assert.ok(ofType('prices').every(({ attributes }) => attributes.amount_cents === 4000))
})

test('a renamed SKU stays linked', async () => {
  const { products } = setup()
  await products.importProduct(7, 'eur')
  bySku('TEE-1').attributes.code = 'RENAMED'

  const { variants: after } = await products.getProduct(7)
  assert.deepEqual([after[0]?.status, after[0]?.skuCode], ['linked', 'RENAMED'])
})

test('an existing SKU is never touched until the merchant links it', async () => {
  existingSku('TEE-1', { merchant: 'data' })
  const { products } = setup()

  const imported = await products.importProduct(7, 'eur')
  assert.deepEqual([imported.variants[0]?.status, imported.variants[0]?.conflict], ['conflict', 'existing_sku'])
  assert.deepEqual(bySku('TEE-1').attributes.metadata, { merchant: 'data' })
  assert.deepEqual(ofType('prices').map(({ attributes }) => attributes.sku_code), ['TEE-2'])

  await products.linkVariant(7, 1)
  assert.deepEqual(bySku('TEE-1').attributes.metadata, {
    merchant: 'data',
    printful_variant_id: 1,
    printful_product_id: 7,
  })
  assert.equal(bySku('TEE-1').relationships.shipping_category?.data.id, ofType('shipping_categories')[0]?.id)
  await assert.rejects(products.linkVariant(7, 2), { status: 409 })
})

test('conflicts say when a SKU is linked elsewhere or a code is repeated', async () => {
  existingSku('TEE-1', { printful_variant_id: 99, printful_product_id: 98 })
  variants.push(variant(3, { sku: 'TEE-2' }))

  const { variants: found } = await setup().products.getProduct(7)
  assert.deepEqual(found.map(({ conflict }) => conflict), ['linked_elsewhere', undefined, 'duplicate_code'])
})

test('prices are skipped without a matching currency or a retail price', async () => {
  variants = [
    variant(1),
    variant(2, { currency: 'JPY', retail_price: '3500' }),
    variant(3, { currency: 'JPY', retail_price: null }),
  ]
  const result = await setup().products.importProduct(7, 'jpy')

  assert.deepEqual(result.variants.map(({ priceStatus }) => priceStatus), ['currency_mismatch', 'set', 'no_retail_price'])
  // The yen has no cents
  assert.deepEqual(ofType('prices').map(({ attributes }) => attributes.amount_cents), [3500])
})

test('unavailable variants are skipped and a missing SKU code is generated', async () => {
  variants = [variant(1, { synced: false }), variant(2, { is_ignored: true }), variant(3, { sku: null })]
  await setup().products.importProduct(7, 'eur')
  assert.deepEqual(ofType('skus').map(({ attributes }) => attributes.code), ['PRINTFUL-3'])
})

test('one refused variant does not stop the others', async () => {
  refuseCode = 'TEE-1'
  const { errors } = await setup().products.importProduct(7, 'eur')
  assert.deepEqual(errors.map(({ variantId }) => variantId), [1])
  assert.ok(bySku('TEE-2'))
})

test('products with more than one page of variants import once each, through rate limits', async () => {
  variants = Array.from({ length: 60 }, (_, i) => variant(i + 1))
  rateLimitNext = true
  const { products } = setup()
  for (let after: number | null = 0; after !== null; ) after = (await products.importProduct(7, 'eur', after)).next
  const { errors, variants: after, next } = await products.importProduct(7, 'eur')

  assert.equal(next, null)

  assert.deepEqual(errors, [])
  assert.ok(after.every(({ priceStatus }) => priceStatus === 'set'))
  assert.equal(ofType('skus').length, 60)
  assert.equal(ofType('prices').length, 60)
})

test('only a permitted user of the connected organization and mode gets in', async (t) => {
  const { cl, products } = setup()
  const server = createServer(createHandler(cl, products, {} as Orders)).listen(0)
  t.after(() => server.close())
  const call = async (token?: string, path = 'products/7', method = 'GET') => {
    const url = `http://localhost:${(server.address() as AddressInfo).port}/api/${path}`
    return (await fetch(url, { method, headers: token ? { Authorization: `Bearer ${token}` } : {} })).status
  }

  assert.equal(await call(), 401)
  assert.equal(await call('bad'), 401)
  assert.equal(await call(jwt('other')), 403)
  assert.equal(await call(jwt('demo', false)), 403)
  assert.equal(await call(jwt()), 200)
  assert.equal(await call(jwt(), 'products/7/import', 'POST'), 400)
  assert.equal(await call(jwt(), 'nope'), 404)

  // A storefront token is public and can only read
  tokenPermissions = { skus: { actions: ['read'] }, prices: { actions: ['read'] } }
  assert.equal(await call(jwt(), 'products/7/import?priceListId=eur', 'POST'), 403)
  assert.equal(ofType('skus').length, 0)
})

test('a Commerce Layer webhook syncs its shipment only when signed with a known secret', async (t) => {
  const { cl, products } = setup()
  const synced: string[] = []
  let failNext = false
  const orders = {
    sync: async (id: string) => {
      if (failNext) throw new Error('Printful is down')
      synced.push(id)
    },
  } as unknown as Orders
  const server = createServer(createHandler(cl, products, orders, { commerceLayer: ['old', 'secret'] })).listen(0)
  t.after(() => server.close())
  const body = JSON.stringify({ data: { id: 'shp1', type: 'shipments', attributes: { status: 'picking' } } })
  const sign = (secret: string, text = body) => createHmac('sha256', secret).update(text).digest('base64')
  const call = async (signature?: string, text = body) => {
    const url = `http://localhost:${(server.address() as AddressInfo).port}/api/webhooks/commercelayer`
    const headers = signature ? { 'X-CommerceLayer-Signature': signature } : undefined
    return (await fetch(url, { method: 'POST', headers, body: text })).status
  }

  assert.equal(await call(), 401)
  assert.equal(await call(sign('wrong')), 401)
  assert.equal(await call(sign('secret'), body.replace('shp1', 'shp2')), 401)
  assert.deepEqual(synced, [])

  assert.equal(await call(sign('secret')), 200)
  assert.equal(await call(sign('old')), 200)
  assert.deepEqual(synced, ['shp1', 'shp1'])

  assert.equal(await call(sign('secret', '{}'), '{}'), 400)
  // A temporary failure answers 5xx, so Commerce Layer retries
  failNext = true
  assert.equal(await call(sign('secret')), 500)
})

test('a Printful webhook syncs the shipment of its order only at the secret address', async (t) => {
  const { cl, products } = setup()
  const synced: string[] = []
  const orders = { sync: async (id: string) => void synced.push(id) } as unknown as Orders
  const server = createServer(createHandler(cl, products, orders, { printful: 's3cret' })).listen(0)
  t.after(() => server.close())
  const call = async (secret: string, body: unknown) => {
    const url = `http://localhost:${(server.address() as AddressInfo).port}/api/webhooks/printful/${secret}`
    return (await fetch(url, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) })).status
  }
  const event = (externalId: unknown) => ({ type: 'package_shipped', data: { order: { id: 9, external_id: externalId } } })

  assert.equal(await call('wrong', event('shp1')), 404)
  assert.equal(await call('s3cret-', event('shp1')), 404)
  assert.deepEqual(synced, [])

  assert.equal(await call('s3cret', event('shp1')), 200)
  // Orders created outside this integration are acknowledged and ignored
  assert.equal(await call('s3cret', event(null)), 200)
  assert.equal(await call('s3cret', event('../skus')), 200)
  assert.equal(await call('s3cret', 'not json'), 400)
  assert.deepEqual(synced, ['shp1'])

  // A retail price changed in Printful reaches the price the app keeps
  await products.importProduct(7, 'eur')
  variants[0]!.retail_price = '50.00'
  assert.equal(await call('s3cret', { type: 'product_updated', data: { sync_product: { id: 7 } } }), 200)
  assert.equal(ofType('prices')[0]?.attributes.amount_cents, 5000)
})
