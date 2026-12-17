// Throwaway trial: checks on real accounts the assumptions listed at the end of docs/adr/0001.
// Run from the repository root: node --env-file=.env trial/trial.mjs
// Commerce Layer: test mode only. Printful: creates one draft, never confirms it, then cancels it.
// shortcut: Commerce Layer test resources are not deleted, find them by reference_origin "printful-trial".

const { CL_SLUG, CL_CLIENT_ID, CL_CLIENT_SECRET, PRINTFUL_TOKEN, PRINTFUL_STORE_ID } = process.env
for (const name of ['CL_SLUG', 'CL_CLIENT_ID', 'CL_CLIENT_SECRET', 'PRINTFUL_TOKEN']) {
  if (!process.env[name]) throw new Error(`Missing ${name} in .env`)
}
if (!/^[a-z0-9-]+$/i.test(CL_SLUG)) throw new Error('CL_SLUG must be only the slug, e.g. "my-org"')

const run = Date.now().toString(36)
const origin = { reference: run, reference_origin: 'printful-trial' }
const results = []
function report(name, ok, detail) {
  results.push({ check: name, result: ok ? 'PASS' : 'FAIL', detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}: ${detail}`)
}

async function request(url, { method = 'GET', headers, body } = {}) {
  const res = await fetch(url, { method, headers, body: body && JSON.stringify(body) })
  const text = await res.text()
  if (!res.ok) {
    const error = new Error(`${method} ${new URL(url).pathname} -> ${res.status} ${text.slice(0, 600)}`)
    error.status = res.status
    throw error
  }
  return text ? JSON.parse(text) : null
}

// --- Printful

const printful = async (path, options) =>
  (
    await request(`https://api.printful.com${path}`, {
      ...options,
      headers: {
        Authorization: `Bearer ${PRINTFUL_TOKEN}`,
        'Content-Type': 'application/json',
        ...(PRINTFUL_STORE_ID && { 'X-PF-Store-Id': PRINTFUL_STORE_ID }),
      },
    })
  ).result

async function findSyncVariant() {
  for (const { id } of await printful('/store/products?status=synced')) {
    const { sync_variants } = await printful(`/store/products/${id}`)
    const variant = sync_variants.find((v) => v.synced && !v.is_ignored)
    if (variant) return variant
  }
  throw new Error('No synced product in the Printful store: create one with a print file first')
}

// --- Commerce Layer

const { access_token } = await request('https://auth.commercelayer.io/oauth/token', {
  method: 'POST',
  headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
  body: { grant_type: 'client_credentials', client_id: CL_CLIENT_ID, client_secret: CL_CLIENT_SECRET },
})
const claims = JSON.parse(Buffer.from(access_token.split('.')[1], 'base64url'))
if (claims.test !== true) throw new Error('These are not Commerce Layer TEST credentials. Nothing was created.')

const cl = (path, method, data) =>
  request(`https://${CL_SLUG}.commercelayer.io/api/${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${access_token}`,
      Accept: 'application/vnd.api+json',
      'Content-Type': 'application/vnd.api+json',
    },
    body: data && { data },
  })
const link = (resources) =>
  Object.fromEntries(Object.entries(resources).map(([key, { type, id }]) => [key, { data: { type, id } }]))
const create = async (type, attributes, related = {}) =>
  (await cl(type, 'POST', { type, attributes: { ...origin, ...attributes }, relationships: link(related) })).data
const update = async ({ type, id }, attributes, related = {}) =>
  (await cl(`${type}/${id}`, 'PATCH', { type, id, attributes, relationships: link(related) })).data
const fetchOne = async ({ type, id }) => (await cl(`${type}/${id}`)).data

async function waitFor(read, done) {
  let value
  for (let attempt = 0; attempt < 10; attempt++) {
    value = await read()
    if (done(value)) break
    await new Promise((resolve) => setTimeout(resolve, 2000))
  }
  return value
}

// --- Trial

const [store] = PRINTFUL_STORE_ID ? [await printful(`/stores/${PRINTFUL_STORE_ID}`)] : await printful('/stores')
console.log(`Printful store type: "${store.type}"`)
const variant = await findSyncVariant()

console.log('Creating Commerce Layer test resources...')
const address = await create('addresses', {
  first_name: 'Trial',
  last_name: 'Order',
  line_1: 'Via Roma 1',
  city: 'Milano',
  zip_code: '20121',
  state_code: 'MI',
  country_code: 'IT',
  phone: '+390200000000',
})
const merchant = await create('merchants', { name: `Trial ${run}` }, { address })
const priceList = await create('price_lists', { name: `Trial ${run}`, currency_code: 'EUR' })
const inventoryModel = await create('inventory_models', { name: `Trial ${run}`, strategy: 'split_shipments' })
const stockLocation = await create('stock_locations', { name: `Trial ${run}` }, { address })
await create(
  'inventory_stock_locations',
  { priority: 1 },
  { stock_location: stockLocation, inventory_model: inventoryModel },
)
const market = await create(
  'markets',
  { name: `Trial ${run}` },
  { merchant, price_list: priceList, inventory_model: inventoryModel },
)
await create('shipping_methods', { name: `Trial ${run}`, price_amount_cents: 0 }, { market })
const gateway = await create('manual_gateways', { name: `Trial ${run}` })
const paymentMethod = await create(
  'payment_methods',
  { payment_source_type: 'wire_transfers', price_amount_cents: 0 },
  { market, payment_gateway: { type: 'payment_gateways', id: gateway.id } },
)

const printfulCategory = await create('shipping_categories', { name: `Printful trial ${run}` })
const otherCategory = await create('shipping_categories', { name: `Other trial ${run}` })
const printfulCode = `TRIAL-PRINTFUL-${run}`
const otherCode = `TRIAL-OTHER-${run}`
const printfulSku = await create(
  'skus',
  { code: printfulCode, name: 'Trial Printful SKU', do_not_track: true },
  { shipping_category: printfulCategory },
)
const otherSku = await create(
  'skus',
  { code: otherCode, name: 'Trial other SKU' },
  { shipping_category: otherCategory },
)
for (const sku of [printfulSku, otherSku]) {
  await create('prices', { amount_cents: 1000 }, { price_list: priceList, sku })
}
await create('stock_items', { quantity: 10 }, { stock_location: stockLocation, sku: otherSku })

const order = await create('orders', { guest: true, customer_email: 'trial@example.com' }, { market })
await create('line_items', { sku_code: otherCode, quantity: 1 }, { order })

// Check: is an untracked SKU sellable, and does it need a stock item?
const addPrintfulLine = () => create('line_items', { sku_code: printfulCode, quantity: 1 }, { order })
try {
  await addPrintfulLine()
  report('Untracked SKU is sellable', true, 'no stock item needed')
} catch (error) {
  if (error.status !== 422) throw error
  console.log(`Refused without a stock item: ${error.message}`)
  await create('stock_items', { quantity: 0 }, { stock_location: stockLocation, sku: printfulSku })
  await addPrintfulLine()
  report('Untracked SKU is sellable', true, 'but it needs a stock item, quantity 0 is enough')
}

// Check: does a mixed order split by shipping category?
await update(order, {}, { shipping_address: address, billing_address: address })
async function readShipments() {
  const { data, included = [] } = await cl(
    `orders/${order.id}/shipments?include=shipping_category,stock_line_items`,
  )
  return data.map((shipment) => ({
    type: shipment.type,
    id: shipment.id,
    category: shipment.relationships.shipping_category.data?.id,
    codes: included
      .filter((item) => shipment.relationships.stock_line_items.data?.some(({ id }) => id === item.id))
      .filter((item) => item.type === 'stock_line_items')
      .map((item) => item.attributes.sku_code),
  }))
}
const shipments = await waitFor(readShipments, (list) => list.length >= 2)
const printfulShipment = shipments.find(({ codes }) => codes.includes(printfulCode))
report(
  'Mixed order splits by shipping category',
  shipments.length === 2 && printfulShipment?.category === printfulCategory.id && printfulShipment.codes.length === 1,
  `${shipments.length} shipment(s): ${shipments.map(({ codes }) => codes.join(' + ')).join(' | ')}`,
)
if (!printfulShipment) throw new Error('No shipment contains the Printful SKU, the remaining checks cannot run')

for (const shipment of shipments) {
  const { data: methods } = await cl(`shipments/${shipment.id}/available_shipping_methods`)
  if (!methods.length) throw new Error(`No shipping method available for shipment ${shipment.id}`)
  await update(shipment, {}, { shipping_method: methods[0] })
}
await update(order, {}, { payment_method: paymentMethod })
await create('wire_transfers', {}, { order })
await update(order, { _place: true })
await update(order, { _approve: true })
await update(order, { _capture: true })

// Check: picking after capture, then on_hold and back
const statusBecomes = async (status) =>
  (await waitFor(() => fetchOne(printfulShipment), (s) => s.attributes.status === status)).attributes.status
const captured = await statusBecomes('picking')
report('Capture moves the shipment to picking', captured === 'picking', captured)
try {
  await update(printfulShipment, { _on_hold: true })
  const held = await statusBecomes('on_hold')
  await update(printfulShipment, { _picking: true })
  const resumed = await statusBecomes('picking')
  report('Shipment goes on_hold and back', held === 'on_hold' && resumed === 'picking', `${held} -> ${resumed}`)
} catch (error) {
  report('Shipment goes on_hold and back', false, error.message)
}

// Check: parcel with Printful tracking
try {
  const box = await create(
    'packages',
    { name: `Printful ${run}`, length: 1, width: 1, height: 1, unit_of_length: 'cm' },
    { stock_location: stockLocation },
  )
  const parcel = await create(
    'parcels',
    {
      weight: 1,
      unit_of_weight: 'gr',
      tracking_number: 'TRIAL123456',
      metadata: { tracking_url: 'https://example.com/track/TRIAL123456' },
    },
    { shipment: printfulShipment, package: box },
  )
  const { tracking_number, metadata } = (await fetchOne(parcel)).attributes
  report(
    'Parcel stores tracking number and URL',
    tracking_number === 'TRIAL123456' && Boolean(metadata?.tracking_url),
    `${tracking_number}, ${metadata?.tracking_url}`,
  )
} catch (error) {
  report('Parcel stores tracking number and URL', false, error.message)
}

// Check: Printful draft, duplicate external_id refused
const draftOrder = {
  external_id: printfulShipment.id,
  shipping: 'STANDARD',
  recipient: {
    name: 'Trial Order',
    address1: 'Via Roma 1',
    city: 'Milano',
    state_code: 'MI',
    country_code: 'IT',
    zip: '20121',
  },
  items: [{ sync_variant_id: variant.id, quantity: 1 }],
}
const createDraft = () => printful('/orders?confirm=false', { method: 'POST', body: draftOrder })
const drafts = []
try {
  drafts.push(await createDraft())
  report('Printful creates a draft', drafts[0].status === 'draft', `status ${drafts[0].status}`)
  try {
    drafts.push(await createDraft())
    report('Printful refuses a duplicate external_id', false, 'a second draft was created')
  } catch (error) {
    report('Printful refuses a duplicate external_id', error.status === 400, error.message)
  }
} catch (error) {
  report('Printful creates a draft', false, error.message)
} finally {
  for (const { id } of drafts) {
    await printful(`/orders/${id}`, { method: 'DELETE' }).catch((error) =>
      console.log(`Cancel Printful draft ${id} by hand: ${error.message}`),
    )
  }
}

console.table(results)
if (results.some(({ result }) => result === 'FAIL')) process.exitCode = 1
