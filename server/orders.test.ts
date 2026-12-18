import assert from 'node:assert/strict'
import { after, beforeEach, mock, test } from 'node:test'
import { PGlite } from '@electric-sql/pglite'
import type { CommerceLayer, Resource } from './commerceLayer.ts'
import { type Db, schema } from './db.ts'
import { orders } from './orders.ts'
import { type Printful, type PrintfulOrder, type PrintfulOrderInput, type PrintfulPackage, printful } from './printful.ts'
import { ApiError } from './request.ts'

const memory = new PGlite()
const db: Db = memory
await memory.exec(schema)
after(() => memory.close())

interface FakeShipment {
  status: string
  orderStatus?: string
  printfulVariantId?: number
  shippingMethod?: object
  weight?: number
}
let shipments: Record<string, FakeShipment>
let created: Array<Resource & { related: Record<string, { id: string }> }>
let printfulOrders: Map<string, PrintfulOrder & { input: PrintfulOrderInput }>
let refuseCancel: Error | undefined
let failCreate: Error | undefined
let confirmStatus: string
let isTest: boolean
let confirmed: number[]

const cl = {
  slug: 'demo',
  isTest: async () => isTest,
  list: async (type: string, filters: Record<string, string>) => {
    if (type === 'packages') {
      return created.filter((item) => item.type === type && item.related.stock_location!.id === filters.stock_location_id_eq)
    }
    return Object.entries(shipments)
      .filter(([, { status }]) => status === 'picking')
      .map(([id]) => ({ id, type: 'shipments', attributes: { number: `N-${id}` } }))
  },
  create: async (type: string, attributes: Record<string, unknown>, related: Record<string, { id: string }>) => {
    const item = { id: `${type}-${created.length}`, type, attributes, related }
    created.push(item)
    return item
  },
  fetchOne: async (type: string, id: string) => ({ id, type, attributes: { status: shipments[id]!.status } }),
  fetchWith: async (type: string, id: string) => {
    const shipment = shipments[id]
    if (!shipment) throw new ApiError(404, 'not found')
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
      parcels: created.filter((item) => item.type === 'parcels' && item.related.shipment!.id === id),
      shipping_method: [{ id: 'method', type: 'shipping_methods', attributes: { metadata: shipment.shippingMethod ?? {} } }],
      stock_line_items: [{ id: 'line', type: 'stock_line_items', attributes: { sku_code: 'TEE', quantity: 2 } }],
      sku: [{ id: 'sku', type: 'skus', attributes: { metadata: { printful_variant_id: shipment.printfulVariantId }, weight: shipment.weight, unit_of_weight: 'oz' } }],
    }
    return { resource: { id, type, attributes: { status: shipment.status } }, related: (_: Resource, name: string) => included[name] ?? [] }
  },
  update: async ({ id }: { id: string }, attributes: Record<string, unknown>) => {
    shipments[id]!.status = attributes._on_hold ? 'on_hold' : attributes._ship ? 'shipped' : 'picking'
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

const submissions = orders(db, cl, pf)
const rows = async () => (await db.query('select shipment_id, status, attempts, error from submissions')).rows
const makeDue = () => db.query('update submissions set next_attempt_at = now()')

beforeEach(async () => {
  await db.query('delete from submissions')
  shipments = { s1: { status: 'picking', printfulVariantId: 11 } }
  printfulOrders = new Map()
  created = []
  refuseCancel = undefined
  failCreate = undefined
  confirmStatus = 'pending'
  isTest = true
  confirmed = []
})

test('a test shipment becomes one Printful draft that is never confirmed', async () => {
  await submissions.run()
  await submissions.run()

  assert.equal(printfulOrders.size, 1)
  assert.deepEqual(confirmed, [])
  const { input } = printfulOrders.get('s1')!
  assert.deepEqual(input.items, [{ sync_variant_id: 11, quantity: 2 }])
  assert.equal(input.shipping, 'STANDARD')
  assert.equal(input.recipient.name, 'Ada Rossi')
  assert.equal(input.recipient.email, 'ada@example.com')
  assert.equal((await rows())[0].status, 'submitted')
})

test('a live shipment is confirmed once, with the mapped shipping method', async () => {
  isTest = false
  shipments.s1!.shippingMethod = { printful_shipping: 'PRINTFUL_FAST' }
  await submissions.run()
  await submissions.run()

  assert.deepEqual(confirmed, [1])
  assert.equal(printfulOrders.get('s1')!.input.shipping, 'PRINTFUL_FAST')
})

test('a crash after confirming does not confirm again', async () => {
  isTest = false
  await submissions.run()
  await db.query(`update submissions set status = 'pending', next_attempt_at = now()`)
  await submissions.run()

  assert.deepEqual(confirmed, [1])
  assert.equal((await rows())[0].status, 'submitted')
})

test('a shipment the merchant must fix goes on hold, then retry sends it', async () => {
  shipments.s1!.printfulVariantId = undefined
  shipments.s2 = { status: 'picking', printfulVariantId: 12 }
  await submissions.run()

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
  await submissions.run()
  assert.equal((await rows())[0].status, 'failed')

  failCreate = undefined
  shipments.s1!.status = 'picking'
  await submissions.run()
  assert.equal((await rows())[0].status, 'submitted')
})

test('a refused payment goes on hold and can be confirmed again', async () => {
  isTest = false
  confirmStatus = 'failed'
  await submissions.run()
  assert.match((await submissions.listProblems())[0]!.error, /payment method/)

  confirmStatus = 'pending'
  await submissions.retry('s1')
  assert.deepEqual(confirmed, [1, 1])
  assert.equal(printfulOrders.size, 1)
})

test('a temporary error waits, then gives up after five attempts', async () => {
  failCreate = new ApiError(503, 'unavailable')
  await submissions.run()
  await submissions.run()
  assert.deepEqual(await rows(), [{ shipment_id: 's1', status: 'pending', attempts: 1, error: 'unavailable' }])
  assert.equal(shipments.s1!.status, 'picking')

  for (let attempt = 2; attempt <= 5; attempt++) {
    await makeDue()
    await submissions.run()
  }
  assert.equal((await rows())[0].status, 'failed')
  assert.equal(shipments.s1!.status, 'on_hold')
})

test('stored errors never contain customer data', async () => {
  failCreate = new ApiError(400, 'Cannot ship to Ada Rossi, Via Roma 1, 20121 Milano (ada@example.com)')
  await submissions.run()
  assert.equal((await rows())[0].error, 'Cannot ship to ***, ***, *** *** (***)')

  failCreate = new Error('Via Roma 1')
  await submissions.retry('s1')
  assert.equal((await rows())[0].error, 'The request could not be completed')
})

test('shipments canceled, held or deleted before sending are dropped', async () => {
  await db.query(
    `insert into submissions (organization, test, shipment_id, shipment_number) values ('demo', true, 's1', ''), ('demo', true, 'gone', '')`,
  )
  shipments.s1!.status = 'on_hold'
  await submissions.run()
  assert.deepEqual(await rows(), [])
  assert.equal(printfulOrders.size, 0)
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
  await submissions.run()
  assert.match((await submissions.listProblems())[0]!.error, /canceled in Printful/)
})

test('each package becomes one parcel, and the last one ships the shipment', async () => {
  await submissions.run()
  const order = printfulOrders.get('s1')!
  Object.assign(order, { status: 'partial', shipments: [parcel(1), parcel(2, { shipped_at: null })] })
  await submissions.run()
  await submissions.run()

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
  await submissions.run()
  await submissions.run()
  assert.deepEqual(parcels().map(({ attributes }) => attributes.tracking_number), ['TRACK-1', 'TRACK-2'])
  assert.equal(created.filter(({ type }) => type === 'packages').length, 1)
  assert.equal(shipments.s1!.status, 'shipped')
  assert.equal((await rows())[0].status, 'closed')
})

test('a parcel weighs as much as its SKUs when they have a weight', async () => {
  shipments.s1!.weight = 4.5
  await submissions.run()
  Object.assign(printfulOrders.get('s1')!, { status: 'fulfilled', shipments: [parcel(1)] })
  await submissions.run()
  assert.deepEqual([parcels()[0]!.attributes.weight, parcels()[0]!.attributes.unit_of_weight], [9, 'oz'])
})

test('a fully refunded order is canceled in Printful, once', async () => {
  await submissions.run()
  shipments.s1!.orderStatus = 'cancelled'
  await submissions.run()
  await submissions.run()
  assert.equal(printfulOrders.get('s1')!.status, 'canceled')
  assert.equal((await rows())[0].status, 'closed')
  assert.deepEqual(await submissions.listProblems(), [])
})

test('an order refunded before it was sent never reaches Printful', async () => {
  shipments.s1!.orderStatus = 'cancelled'
  await submissions.run()
  await submissions.run()
  assert.equal(printfulOrders.size, 0)
  assert.equal((await rows())[0].status, 'closed')
})

test('a refused cancellation is shown until the merchant dismisses it', async () => {
  await submissions.run()
  shipments.s1!.status = 'cancelled'
  refuseCancel = new ApiError(400, 'in production')
  await submissions.run()
  const [problem] = await submissions.listProblems()
  assert.equal(problem?.action, 'dismiss')
  assert.match(problem!.error, /may still be produced and charged/)

  await assert.rejects(submissions.retry('s1'), { status: 409 })
  await submissions.dismiss('s1')
  await submissions.run()
  assert.deepEqual(await submissions.listProblems(), [])
})

test('a cancellation is repeated when Printful does not answer', async () => {
  await submissions.run()
  shipments.s1!.orderStatus = 'cancelled'
  refuseCancel = new ApiError(503, 'unavailable')
  await submissions.run()
  assert.equal((await rows())[0].status, 'submitted')
  refuseCancel = undefined
  await submissions.run()
  assert.equal(printfulOrders.get('s1')!.status, 'canceled')
})

test('an order Printful puts on hold holds the shipment until Printful resumes it', async () => {
  await submissions.run()
  Object.assign(printfulOrders.get('s1')!, { status: 'onhold', error: 'Address in Milano is not valid' })
  await submissions.run()
  assert.equal(shipments.s1!.status, 'on_hold')
  assert.deepEqual(await submissions.listProblems(), [
    {
      shipmentId: 's1',
      shipmentNumber: 'N-s1',
      error: 'Printful put the order on hold: Address in *** is not valid. Solve it in Printful and the shipment is released',
      action: null,
    },
  ])

  await submissions.run()
  assert.equal(shipments.s1!.status, 'on_hold')

  Object.assign(printfulOrders.get('s1')!, { status: 'inprocess', error: null })
  await submissions.run()
  assert.equal(shipments.s1!.status, 'picking')
  assert.equal((await rows())[0].status, 'submitted')
  assert.deepEqual(await submissions.listProblems(), [])
})

test('a hold the merchant lifts by hand is not placed again', async () => {
  await submissions.run()
  printfulOrders.get('s1')!.status = 'onhold'
  await submissions.run()
  shipments.s1!.status = 'picking'
  await submissions.run()
  assert.equal(shipments.s1!.status, 'picking')
  assert.equal((await submissions.listProblems()).length, 1)
})

test('an order canceled in Printful is held until the merchant refunds it', async () => {
  await submissions.run()
  printfulOrders.get('s1')!.status = 'canceled'
  await submissions.run()
  assert.equal(shipments.s1!.status, 'on_hold')
  assert.match((await submissions.listProblems())[0]!.error, /will not be shipped/)

  refuseCancel = new Error('cancel must not be called for a canceled order')
  shipments.s1!.orderStatus = 'cancelled'
  await submissions.run()
  assert.equal((await rows())[0].status, 'closed')
  assert.deepEqual(await submissions.listProblems(), [])
})

test('a shipment the merchant put on hold is never released', async () => {
  await submissions.run()
  shipments.s1!.status = 'on_hold'
  printfulOrders.get('s1')!.status = 'failed'
  await submissions.run()
  assert.match((await submissions.listProblems())[0]!.error, /could not process/)

  printfulOrders.get('s1')!.status = 'pending'
  await submissions.run()
  assert.equal(shipments.s1!.status, 'on_hold')
  assert.deepEqual(await submissions.listProblems(), [])
})

test('a run past its deadline starts no new work', async () => {
  await submissions.run(Date.now() - 1)
  assert.equal(printfulOrders.size, 0)
  assert.equal((await rows())[0].attempts, 0)

  await submissions.run()
  printfulOrders.get('s1')!.status = 'onhold'
  await submissions.run(Date.now() - 1)
  assert.equal(shipments.s1!.status, 'picking')
})

test('a missing shipment never cancels the Printful order', async () => {
  await submissions.run()
  delete shipments.s1
  await submissions.run()
  assert.equal(printfulOrders.get('s1')!.status, 'draft')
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
