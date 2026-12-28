import assert from 'node:assert/strict'
import { beforeEach, mock, test } from 'node:test'
import type { CommerceLayer, Resource } from './commerceLayer.ts'
import { type PrintfulState, orders } from './orders.ts'
import { type Printful, type PrintfulOrder, type PrintfulOrderInput, type PrintfulPackage, printful } from './printful.ts'
import { ApiError } from './request.ts'

interface FakeShipment {
  status: string
  orderStatus?: string
  printfulVariantId?: number
  shippingMethod?: object
  weight?: number
  /** Shipping category code, `printful` when missing. */
  category?: string
  metadata: PrintfulState
}
let shipments: Record<string, FakeShipment>
let created: Array<Resource & { related: Record<string, { id: string }> }>
let printfulOrders: Map<string, PrintfulOrder & { input: PrintfulOrderInput }>
let refuseCancel: Error | undefined
let failCreate: Error | undefined
let raceOnCreate: boolean
let confirmStatus: string
let isTest: boolean
let confirmed: number[]
let marketFilters: Record<string, string> | undefined

const shipmentResource = (id: string): Resource => {
  const { status, metadata } = shipments[id]!
  return { id, type: 'shipments', attributes: { number: `N-${id}`, status, metadata: { ...metadata } } }
}

const cl = {
  slug: 'demo',
  isTest: async () => isTest,
  list: async (type: string, filters: Record<string, string>) => {
    if (type === 'markets') {
      marketFilters = filters
      return [{ id: 'eu', type: 'markets', attributes: { name: 'EU' } }]
    }
    if (type === 'packages') {
      return created.filter((item) => item.type === type && item.related.stock_location!.id === filters.stock_location_id_eq)
    }
    const statuses = filters.status_in?.split(',') ?? (filters.status_eq ? [filters.status_eq] : undefined)
    const contains = Object.entries(JSON.parse(filters.metadata_jcont ?? '{}'))
    return Object.entries(shipments)
      .filter(([, { status }]) => !statuses || statuses.includes(status))
      .filter(([, { metadata }]) => contains.every(([key, value]) => (metadata as any)[key] === value))
      .map(([id]) => shipmentResource(id))
  },
  create: async (type: string, attributes: Record<string, unknown>, related: Record<string, { id: string }>) => {
    const item = { id: `${type}-${created.length}`, type, attributes, related }
    created.push(item)
    return item
  },
  fetchOne: async (_: string, id: string) => shipmentResource(id),
  fetchWith: async (_: string, id: string) => {
    const shipment = shipments[id]
    // Commerce Layer answers 403, not 404, to an ID made only of digits
    if (!shipment) throw new ApiError(/^\d+$/.test(id) ? 403 : 404, 'not found')
    const included: Record<string, Resource[]> = {
      shipping_address: [
        {
          id: 'address',
          type: 'addresses',
          attributes: { first_name: 'Ada', last_name: 'Rossi', line_1: 'Via Roma 1', city: 'Milano', country_code: 'IT', zip_code: '20121' },
        },
      ],
      order: [{ id: 'order', type: 'orders', attributes: { customer_email: 'ada@example.com', status: shipment.orderStatus ?? 'approved' } }],
      stock_location: [{ id: 'location', type: 'stock_locations', attributes: {} }],
      shipping_category: [{ id: 'category', type: 'shipping_categories', attributes: { code: shipment.category ?? 'printful' } }],
      parcels: created.filter((item) => item.type === 'parcels' && item.related.shipment!.id === id),
      shipping_method: [{ id: 'method', type: 'shipping_methods', attributes: { metadata: shipment.shippingMethod ?? {} } }],
      stock_line_items: [{ id: 'line', type: 'stock_line_items', attributes: { sku_code: 'TEE', quantity: 2 } }],
      sku: [{ id: 'sku', type: 'skus', attributes: { metadata: { printful_variant_id: shipment.printfulVariantId }, weight: shipment.weight, unit_of_weight: 'oz' } }],
    }
    return { resource: shipmentResource(id), related: (_: Resource, name: string) => included[name] ?? [] }
  },
  update: async ({ id }: { id: string }, { metadata, _on_hold, _picking, _ship }: Record<string, any>) => {
    const shipment = shipments[id]!
    if (_on_hold) shipment.status = 'on_hold'
    if (_picking) shipment.status = 'picking'
    if (_ship) shipment.status = 'shipped'
    if (metadata) shipment.metadata = metadata
  },
} as unknown as CommerceLayer

const pf = {
  findOrder: async (externalId: string) => printfulOrders.get(externalId),
  createOrder: async (input: PrintfulOrderInput) => {
    if (failCreate) throw failCreate
    assert.ok(!printfulOrders.has(input.external_id), 'duplicate order')
    const order = {
      id: printfulOrders.size + 1,
      status: 'draft',
      error: null,
      items: [{ id: 500, sync_variant_id: 11 }],
      shipments: [],
      input,
    }
    printfulOrders.set(input.external_id, order)
    // Another call created it first
    if (raceOnCreate) throw new ApiError(400, 'OR-13 External ID already exists')
    return order
  },
  updateOrder: async (id: number, input: PrintfulOrderInput) =>
    Object.assign([...printfulOrders.values()].find((order) => order.id === id)!, { input }),
  confirmOrder: async (id: number) => {
    confirmed.push(id)
    return Object.assign([...printfulOrders.values()].find((order) => order.id === id)!, { status: confirmStatus })
  },
  cancelOrder: async (id: number) => {
    if (refuseCancel) throw refuseCancel
    ;[...printfulOrders.values()].find((order) => order.id === id)!.status = 'canceled'
  },
} as unknown as Printful

const parcel = (id: number, overrides = {}): PrintfulPackage => ({
  id,
  carrier: 'FEDEX',
  tracking_number: `TRACK-${id}`,
  tracking_url: `https://track.test/${id}`,
  shipped_at: 1797429960,
  items: [{ item_id: 500, quantity: 2 }],
  ...overrides,
})
const parcels = () => created.filter(({ type }) => type === 'parcels')

const submissions = orders(cl, pf)
const state = (id = 's1') => shipments[id]!.metadata

/** Presses Check now until every batch is done. */
async function checkAll() {
  const errors = []
  let after: string | null = ''
  do {
    const result = await submissions.checkNow(after)
    errors.push(...result.errors)
    after = result.next
  } while (after)
  return errors
}

beforeEach(() => {
  shipments = { s1: { status: 'picking', printfulVariantId: 11, metadata: {} } }
  printfulOrders = new Map()
  created = []
  refuseCancel = undefined
  failCreate = undefined
  raceOnCreate = false
  confirmStatus = 'pending'
  isTest = true
  confirmed = []
})

test('a test shipment becomes one Printful draft that is never confirmed', async () => {
  await submissions.sync('s1')
  await submissions.sync('s1')

  assert.equal(printfulOrders.size, 1)
  assert.deepEqual(confirmed, [])
  const { input } = printfulOrders.get('s1')!
  assert.deepEqual(input.items, [{ sync_variant_id: 11, quantity: 2 }])
  assert.equal(input.shipping, 'STANDARD')
  assert.equal(input.recipient.name, 'Ada Rossi')
  assert.equal(input.recipient.email, 'ada@example.com')
  assert.deepEqual(state(), {
    printful_status: 'submitted',
    printful_order_id: 1,
    printful_error: null,
    printful_problem: false,
  })
})

test('a live shipment is confirmed once, with the mapped shipping method', async () => {
  isTest = false
  shipments.s1!.shippingMethod = { printful_shipping: 'PRINTFUL_FAST' }
  await submissions.sync('s1')
  await submissions.sync('s1')

  assert.deepEqual(confirmed, [1])
  assert.equal(printfulOrders.get('s1')!.input.shipping, 'PRINTFUL_FAST')
})

test('a crash after confirming does not confirm again', async () => {
  isTest = false
  await submissions.sync('s1')
  shipments.s1!.metadata = {}
  await submissions.sync('s1')

  assert.deepEqual(confirmed, [1])
  assert.equal(state().printful_status, 'submitted')
})

test('two webhook calls at once create one Printful order', async () => {
  raceOnCreate = true
  await submissions.sync('s1')
  assert.equal(printfulOrders.size, 1)
  assert.equal(state().printful_status, 'submitted')
})

test('a shipment the merchant must fix goes on hold, then retry sends it', async () => {
  shipments.s1!.printfulVariantId = undefined
  shipments.s2 = { status: 'picking', printfulVariantId: 12, metadata: {} }
  assert.deepEqual(await checkAll(), [])

  assert.equal(shipments.s1!.status, 'on_hold')
  assert.deepEqual([...printfulOrders.keys()], ['s2'])
  assert.deepEqual(await submissions.listProblems(), [
    {
      shipmentId: 's1',
      shipmentNumber: 'N-s1',
      error: 'SKU TEE is not linked to a Printful variant',
      action: 'retry',
    },
  ])

  shipments.s1!.printfulVariantId = 11
  await submissions.retry('s1')
  assert.equal(shipments.s1!.status, 'picking')
  assert.ok(printfulOrders.has('s1'))
  assert.deepEqual(await submissions.listProblems(), [])
  await assert.rejects(submissions.retry('s1'), { status: 409 })
})

test('a failed shipment resumed in Commerce Layer is sent again', async () => {
  failCreate = new ApiError(400, 'refused')
  await submissions.sync('s1')
  assert.equal(state().printful_status, 'failed')

  failCreate = undefined
  shipments.s1!.status = 'picking'
  await submissions.sync('s1')
  assert.equal(state().printful_status, 'submitted')
})

test('a refused payment goes on hold and can be confirmed again', async () => {
  isTest = false
  confirmStatus = 'failed'
  await submissions.sync('s1')
  assert.match((await submissions.listProblems())[0]!.error, /payment method/)

  confirmStatus = 'pending'
  await submissions.retry('s1')
  assert.deepEqual(confirmed, [1, 1])
  assert.equal(printfulOrders.size, 1)
})

test('a temporary error is thrown for the webhook to retry, and reported by Check now', async () => {
  failCreate = new ApiError(503, 'unavailable')
  await assert.rejects(submissions.sync('s1'), { status: 503 })
  assert.deepEqual(await checkAll(), [{ shipmentId: 's1', message: 'unavailable' }])
  assert.deepEqual(state(), {})
  assert.equal(shipments.s1!.status, 'picking')

  failCreate = undefined
  assert.deepEqual(await checkAll(), [])
  assert.equal(state().printful_status, 'submitted')
})

test('stored errors never contain customer data', async () => {
  failCreate = new ApiError(400, 'Cannot ship to Ada Rossi, Via Roma 1, 20121 Milano (ada@example.com)')
  await submissions.sync('s1')
  assert.equal(state().printful_error, 'Cannot ship to ***, ***, *** *** (***)')

  failCreate = new ApiError(422, 'Via Roma 1')
  await submissions.retry('s1')
  assert.equal(state().printful_error, '***')
})

test('shipments canceled, held or deleted before sending are left alone', async () => {
  shipments.s1!.status = 'on_hold'
  shipments.s2 = { status: 'cancelled', metadata: {} }
  await checkAll()
  await submissions.sync('s2')
  await submissions.sync('gone')
  assert.equal(printfulOrders.size, 0)
  assert.deepEqual([state('s1'), state('s2')], [{}, {}])
})

test('an order canceled in Printful is reported, not sent again', async () => {
  printfulOrders.set('s1', {
    id: 9,
    status: 'canceled',
    error: null,
    items: [],
    shipments: [],
    input: {} as PrintfulOrderInput,
  })
  await submissions.sync('s1')
  assert.match((await submissions.listProblems())[0]!.error, /canceled in Printful/)
})

test('Check now goes through every open shipment in small batches', async () => {
  for (let n = 2; n <= 12; n++) shipments[`s${String(n).padStart(2, '0')}`] = { status: 'picking', printfulVariantId: 11, metadata: {} }
  const first = await submissions.checkNow()
  assert.equal(printfulOrders.size, 5)
  assert.ok(first.next)
  await checkAll()
  assert.equal(printfulOrders.size, 12)
})

test('Check now finds a shipment canceled after it was sent', async () => {
  await submissions.sync('s1')
  shipments.s1!.status = 'cancelled'
  await checkAll()
  assert.equal(printfulOrders.get('s1')!.status, 'canceled')
  assert.equal(state().printful_status, 'closed')
})

test('each package becomes one parcel, and the last one ships the shipment', async () => {
  await submissions.sync('s1')
  const order = printfulOrders.get('s1')!
  Object.assign(order, { status: 'partial', shipments: [parcel(1), parcel(2, { shipped_at: null })] })
  await submissions.sync('s1')
  await submissions.sync('s1')

  assert.deepEqual(parcels().map(({ attributes }) => attributes), [
    {
      weight: 1,
      unit_of_weight: 'gr',
      tracking_number: 'TRACK-1',
      reference: '1',
      reference_origin: 'printful',
      metadata: { tracking_url: 'https://track.test/1', carrier: 'FEDEX' },
    },
  ])
  assert.equal(shipments.s1!.status, 'picking')

  Object.assign(order, { status: 'fulfilled', shipments: [parcel(1), parcel(2)] })
  await submissions.sync('s1')
  await submissions.sync('s1')
  assert.deepEqual(parcels().map(({ attributes }) => attributes.tracking_number), ['TRACK-1', 'TRACK-2'])
  assert.equal(created.filter(({ type }) => type === 'packages').length, 1)
  assert.equal(shipments.s1!.status, 'shipped')
  assert.equal(state().printful_status, 'closed')
})

test('a parcel weighs as much as its SKUs when they have a weight', async () => {
  shipments.s1!.weight = 4.5
  await submissions.sync('s1')
  Object.assign(printfulOrders.get('s1')!, { status: 'fulfilled', shipments: [parcel(1)] })
  await submissions.sync('s1')
  assert.deepEqual([parcels()[0]!.attributes.weight, parcels()[0]!.attributes.unit_of_weight], [9, 'oz'])
})

test('a fully refunded order is canceled in Printful, once', async () => {
  await submissions.sync('s1')
  shipments.s1!.orderStatus = 'cancelled'
  await submissions.sync('s1')
  refuseCancel = new Error('cancel must not be called twice')
  await submissions.sync('s1')
  assert.equal(printfulOrders.get('s1')!.status, 'canceled')
  assert.equal(state().printful_status, 'closed')
  assert.deepEqual(await submissions.listProblems(), [])
})

test('an order refunded before it was sent never reaches Printful', async () => {
  shipments.s1!.orderStatus = 'cancelled'
  await submissions.sync('s1')
  assert.equal(printfulOrders.size, 0)
})

test('a refused cancellation is shown until the merchant dismisses it', async () => {
  await submissions.sync('s1')
  shipments.s1!.status = 'cancelled'
  refuseCancel = new ApiError(400, 'in production')
  await submissions.sync('s1')
  const [problem] = await submissions.listProblems()
  assert.equal(problem?.action, 'dismiss')
  assert.match(problem!.error, /may still be produced and charged/)

  await assert.rejects(submissions.retry('s1'), { status: 409 })
  await submissions.dismiss('s1')
  await checkAll()
  assert.deepEqual(await submissions.listProblems(), [])
  await assert.rejects(submissions.dismiss('s1'), { status: 409 })
})

test('a cancellation is repeated when Printful does not answer', async () => {
  await submissions.sync('s1')
  shipments.s1!.orderStatus = 'cancelled'
  refuseCancel = new ApiError(503, 'unavailable')
  await assert.rejects(submissions.sync('s1'))
  assert.equal(state().printful_status, 'submitted')
  refuseCancel = undefined
  await submissions.sync('s1')
  assert.equal(printfulOrders.get('s1')!.status, 'canceled')
})

test('an order Printful puts on hold holds the shipment until Printful resumes it', async () => {
  await submissions.sync('s1')
  Object.assign(printfulOrders.get('s1')!, { status: 'onhold', error: 'Address in Milano is not valid' })
  await submissions.sync('s1')
  await submissions.sync('s1')
  assert.equal(shipments.s1!.status, 'on_hold')
  assert.deepEqual(await submissions.listProblems(), [
    {
      shipmentId: 's1',
      shipmentNumber: 'N-s1',
      error: 'Printful put the order on hold: Address in *** is not valid. Solve it in Printful and the shipment is released',
      action: null,
    },
  ])

  Object.assign(printfulOrders.get('s1')!, { status: 'inprocess', error: null })
  await submissions.sync('s1')
  assert.equal(shipments.s1!.status, 'picking')
  assert.equal(state().printful_status, 'submitted')
  assert.deepEqual(await submissions.listProblems(), [])
})

test('a hold the merchant lifts by hand is not placed again', async () => {
  await submissions.sync('s1')
  printfulOrders.get('s1')!.status = 'onhold'
  await submissions.sync('s1')
  shipments.s1!.status = 'picking'
  await submissions.sync('s1')
  assert.equal(shipments.s1!.status, 'picking')
  assert.equal((await submissions.listProblems()).length, 1)
})

test('an order canceled in Printful is held until the merchant refunds it', async () => {
  await submissions.sync('s1')
  printfulOrders.get('s1')!.status = 'canceled'
  await submissions.sync('s1')
  assert.equal(shipments.s1!.status, 'on_hold')
  assert.match((await submissions.listProblems())[0]!.error, /will not be shipped/)

  refuseCancel = new Error('cancel must not be called for a canceled order')
  shipments.s1!.orderStatus = 'cancelled'
  await submissions.sync('s1')
  assert.equal(state().printful_status, 'closed')
  assert.deepEqual(await submissions.listProblems(), [])
})

test('a shipment the merchant put on hold is never released', async () => {
  await submissions.sync('s1')
  shipments.s1!.status = 'on_hold'
  printfulOrders.get('s1')!.status = 'failed'
  await submissions.sync('s1')
  assert.match((await submissions.listProblems())[0]!.error, /could not process/)

  printfulOrders.get('s1')!.status = 'pending'
  await submissions.sync('s1')
  assert.equal(shipments.s1!.status, 'on_hold')
  assert.deepEqual(await submissions.listProblems(), [])
})

test('a shipment outside the Printful shipping category is never touched', async () => {
  shipments.mug = { status: 'picking', category: 'warehouse', metadata: {} }
  await submissions.sync('mug')
  assert.equal(shipments.mug!.status, 'picking')
  assert.deepEqual(shipments.mug!.metadata, {})
  assert.equal(printfulOrders.size, 0)
})

test('a missing shipment never cancels the Printful order', async () => {
  await submissions.sync('s1')
  delete shipments.s1
  await submissions.sync('s1')
  assert.equal(printfulOrders.get('s1')!.status, 'draft')
})

test("an order of the Printful store that is not ours is ignored, whatever its external_id", async () => {
  await submissions.sync('4235234213')
  await submissions.sync('order-77')
})

test('creating or updating an order in Printful never confirms it', async (t) => {
  const urls: string[] = []
  mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    urls.push(`${init.method} ${url}`)
    return new Response('{"result":{"id":1,"status":"draft"}}')
  })
  t.after(() => mock.restoreAll())
  const client = printful({ token: 'token' })
  await client.createOrder({} as PrintfulOrderInput)
  await client.updateOrder(1, {} as PrintfulOrderInput)
  assert.deepEqual(urls, [
    'POST https://api.printful.com/orders?confirm=false',
    'PUT https://api.printful.com/orders/1?confirm=false',
  ])
})

test('the markets whose orders would not split Printful lines into their own shipment are named', async () => {
  assert.deepEqual(await submissions.unsplitMarkets(), ['EU'])
  // Disabled markets take no orders
  assert.deepEqual(marketFilters, { inventory_model_strategy_not_eq: 'split_shipments', disabled_at_null: 'true' })
})
