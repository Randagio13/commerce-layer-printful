import assert from 'node:assert/strict'
import { after, beforeEach, mock, test } from 'node:test'
import { PGlite } from '@electric-sql/pglite'
import type { CommerceLayer, Resource } from './commerceLayer.ts'
import { type Db, schema } from './db.ts'
import { orders } from './orders.ts'
import { type Printful, type PrintfulOrderInput, printful } from './printful.ts'
import { ApiError } from './request.ts'

const memory = new PGlite()
const db: Db = memory
await db.query(schema)
after(() => memory.close())

let shipments: Record<string, { status: string; printfulVariantId?: number; shippingMethod?: object }>
let printfulOrders: Map<string, { id: number; status: string; error: string | null; input: PrintfulOrderInput }>
let failCreate: Error | undefined
let confirmStatus: string
let isTest: boolean
let confirmed: number[]

const cl = {
  slug: 'demo',
  isTest: async () => isTest,
  list: async () =>
    Object.entries(shipments)
      .filter(([, { status }]) => status === 'picking')
      .map(([id]) => ({ id, type: 'shipments', attributes: { number: `N-${id}` } })),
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
      order: [{ id: 'order', type: 'orders', attributes: { customer_email: 'ada@example.com' } }],
      shipping_method: [{ id: 'method', type: 'shipping_methods', attributes: { metadata: shipment.shippingMethod ?? {} } }],
      stock_line_items: [{ id: 'line', type: 'stock_line_items', attributes: { sku_code: 'TEE', quantity: 2 } }],
      sku: [{ id: 'sku', type: 'skus', attributes: { metadata: { printful_variant_id: shipment.printfulVariantId } } }],
    }
    return { resource: { id, type, attributes: { status: shipment.status } }, related: (_: Resource, name: string) => included[name] ?? [] }
  },
  update: async ({ id }: { id: string }, attributes: Record<string, unknown>) => {
    shipments[id]!.status = attributes._on_hold ? 'on_hold' : 'picking'
  },
} as unknown as CommerceLayer

const pf = {
  findOrder: async (externalId: string) => printfulOrders.get(externalId),
  createOrder: async (input: PrintfulOrderInput) => {
    if (failCreate) throw failCreate
    assert.ok(!printfulOrders.has(input.external_id), 'duplicate order')
    const order = { id: printfulOrders.size + 1, status: 'draft', error: null, input }
    printfulOrders.set(input.external_id, order)
    return order
  },
  updateOrder: async (id: number, input: PrintfulOrderInput) =>
    Object.assign([...printfulOrders.values()].find((order) => order.id === id)!, { input }),
  confirmOrder: async (id: number) => {
    confirmed.push(id)
    return Object.assign([...printfulOrders.values()].find((order) => order.id === id)!, { status: confirmStatus })
  },
} as unknown as Printful

const submissions = orders(db, cl, pf)
const rows = async () => (await db.query('select shipment_id, status, attempts, error from submissions')).rows
const makeDue = () => db.query('update submissions set next_attempt_at = now()')

beforeEach(async () => {
  await db.query('delete from submissions')
  shipments = { s1: { status: 'picking', printfulVariantId: 11 } }
  printfulOrders = new Map()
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
    { shipmentId: 's1', shipmentNumber: 'N-s1', error: 'SKU TEE is not linked to a Printful variant' },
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
  printfulOrders.set('s1', { id: 9, status: 'canceled', error: null, input: {} as PrintfulOrderInput })
  await submissions.run()
  assert.match((await submissions.listProblems())[0]!.error, /canceled in Printful/)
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
