import type { CommerceLayer, Resource, WithRelated } from './commerceLayer.ts'
import type { Db } from './db.ts'
import type { Printful, PrintfulOrder, PrintfulOrderInput, PrintfulPackage } from './printful.ts'
import { ApiError, HttpError } from './request.ts'

const MAX_ATTEMPTS = 5

/** The merchant has to fix something, so trying again would not help. */
class SubmissionError extends Error {}

export interface Problem {
  shipmentId: string
  shipmentNumber: string
  error: string
  /** Null when the next check tries again by itself. */
  action: 'retry' | 'dismiss' | null
}

export type Orders = ReturnType<typeof orders>

function recipientOf({ resource: shipment, related }: WithRelated): PrintfulOrderInput['recipient'] | undefined {
  const [address] = related(shipment, 'shipping_address')
  if (!address) return undefined
  const { first_name, last_name, company, line_1, line_2, city, state_code, country_code, zip_code, phone } =
    address.attributes
  return {
    name: [first_name, last_name].filter(Boolean).join(' ') || company,
    company,
    address1: line_1,
    address2: line_2,
    city,
    state_code,
    country_code,
    zip: zip_code,
    phone,
    email: related(shipment, 'order')[0]?.attributes.customer_email,
  }
}

function toPrintfulOrder(found: WithRelated): PrintfulOrderInput {
  const { resource: shipment, related } = found
  const [method] = related(shipment, 'shipping_method')
  const recipient = recipientOf(found)
  if (!recipient) throw new SubmissionError('The shipment has no shipping address')

  const items = related(shipment, 'stock_line_items').map((line) => {
    const [sku] = related(line, 'sku')
    const variantId = Number(sku?.attributes.metadata?.printful_variant_id)
    if (!variantId) {
      throw new SubmissionError(`SKU ${line.attributes.sku_code} is not linked to a Printful variant`)
    }
    return { sync_variant_id: variantId, quantity: line.attributes.quantity as number }
  })
  if (!items.length) throw new SubmissionError('The shipment has no items')

  return {
    external_id: shipment.id,
    // shortcut: set printful_shipping in the shipping method metadata, until the setup screen has the mapping
    shipping: method?.attributes.metadata?.printful_shipping ?? 'STANDARD',
    recipient,
    items,
  }
}

/** A full refund also cancels the order in Commerce Layer. */
function isCanceled({ resource: shipment, related }: WithRelated): boolean {
  return (
    shipment.attributes.status === 'cancelled' || related(shipment, 'order')[0]?.attributes.status === 'cancelled'
  )
}

/** What the merchant must know when Printful stops an order by itself. */
function printfulProblem({ status, error }: PrintfulOrder): string | undefined {
  const reason = error ? `: ${error}` : ''
  if (status === 'onhold') return `Printful put the order on hold${reason}. Solve it in Printful and the shipment is released`
  if (status === 'failed') return `Printful could not process the order${reason}. Solve it in Printful and the shipment is released`
  if (status === 'canceled') return 'Canceled in Printful, so it will not be shipped. Refund the order to close this problem'
}

/** The request was understood and rejected, so repeating it would not help. */
function isRefusal(error: unknown): boolean {
  return error instanceof ApiError && [400, 409, 422].includes(error.status)
}

/** Commerce Layer requires a weight. It is a placeholder unless every SKU in the package has one, in the same unit. */
function weigh(
  parcel: PrintfulPackage,
  order: PrintfulOrder,
  { resource: shipment, related }: WithRelated,
): { weight: number; unit_of_weight: string } {
  const skus = related(shipment, 'stock_line_items').flatMap((line) => related(line, 'sku'))
  const weights = parcel.items.map(({ item_id, quantity }) => {
    const variantId = order.items.find(({ id }) => id === item_id)?.sync_variant_id
    const sku = skus.find(({ attributes }) => Number(attributes.metadata?.printful_variant_id) === variantId)
    return { weight: (sku?.attributes.weight ?? 0) * quantity, unit: sku?.attributes.unit_of_weight }
  })
  const unit = weights[0]?.unit
  if (!unit || weights.some((item) => !item.weight || item.unit !== unit)) return { weight: 1, unit_of_weight: 'gr' }
  return { weight: weights.reduce((total, item) => total + item.weight, 0), unit_of_weight: unit }
}

/** Error text that is safe to store: no customer data, even when Printful quotes it back. */
function safeMessage(error: unknown, recipient: PrintfulOrderInput['recipient'] = {}): string {
  if (!(error instanceof SubmissionError || error instanceof HttpError)) return 'The request could not be completed'
  return Object.values(recipient)
    .filter((value) => value && value.length > 2)
    .reduce<string>((message, value) => message.replaceAll(value!, '***'), error.message)
}

export function orders(db: Db, cl: CommerceLayer, pf: Printful) {
  const key = async () => [cl.slug, await cl.isTest()]

  /** Queues the Printful shipments in picking. A failed one found here was resumed by the merchant. */
  async function discover(): Promise<void> {
    const shipments = await cl.list('shipments', { shipping_category_code_eq: 'printful', status_eq: 'picking' })
    for (const { id, attributes } of shipments) {
      await db.query(
        `insert into submissions (organization, test, shipment_id, shipment_number) values ($1, $2, $3, $4)
         on conflict (organization, test, shipment_id) do update
           set status = 'pending', attempts = 0, next_attempt_at = now(), error = null, updated_at = now()
           where submissions.status = 'failed'`,
        [...(await key()), id, attributes.number],
      )
    }
  }

  /** Takes one due row. Moving `next_attempt_at` forward is both the retry delay and a lease if we crash. */
  async function claim(): Promise<{ shipment_id: string; attempts: number } | undefined> {
    const { rows } = await db.query(
      `update submissions
       set attempts = attempts + 1, next_attempt_at = now() + interval '5 minutes' * power(2, attempts), updated_at = now()
       where (organization, test, shipment_id) = (
         select organization, test, shipment_id from submissions
         where organization = $1 and test = $2 and status = 'pending' and next_attempt_at <= now()
         order by next_attempt_at limit 1 for update skip locked
       )
       returning shipment_id, attempts`,
      await key(),
    )
    return rows[0]
  }

  async function sendToPrintful(order: PrintfulOrderInput): Promise<number> {
    const existing = await pf.findOrder(order.external_id)
    if (existing?.status === 'canceled') throw new SubmissionError('This order was canceled in Printful')
    // Already confirmed by an earlier attempt
    if (existing && existing.status !== 'draft' && existing.status !== 'failed') return existing.id

    const draft = existing ? await pf.updateOrder(existing.id, order) : await pf.createOrder(order)
    // Confirming charges the merchant, so test orders stay drafts
    if (await cl.isTest()) return draft.id
    const confirmed = await pf.confirmOrder(draft.id)
    if (confirmed.status === 'failed') {
      throw new SubmissionError(confirmed.error || 'Printful refused the order. Check your Printful payment method')
    }
    return confirmed.id
  }

  async function save(shipmentId: string, assignments: string, values: unknown[] = []): Promise<void> {
    await db.query(
      `update submissions set ${assignments}, updated_at = now()
       where organization = $1 and test = $2 and shipment_id = $3`,
      [...(await key()), shipmentId, ...values],
    )
  }

  async function loadShipment(shipmentId: string): Promise<WithRelated | undefined> {
    const include = 'stock_line_items.sku,shipping_address,shipping_method,order,parcels,stock_location'
    try {
      return await cl.fetchWith('shipments', shipmentId, include)
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) return undefined
      throw error
    }
  }

  async function cancelInPrintful(shipmentId: string): Promise<void> {
    const order = await pf.findOrder(shipmentId)
    // A failed order is neither produced nor charged
    if (order && order.status !== 'canceled' && order.status !== 'failed') {
      try {
        await pf.cancelOrder(order.id)
      } catch (error) {
        if (!isRefusal(error)) throw error
        await save(shipmentId, `status = 'cancel_refused', error = $4`, [
          'Canceled in Commerce Layer, but Printful refused to cancel it. It may still be produced and charged',
        ])
        return
      }
    }
    await save(shipmentId, `status = 'closed', error = null`)
  }

  async function printfulPackage(stockLocation: Resource): Promise<Resource> {
    const [existing] = await cl.list('packages', {
      stock_location_id_eq: stockLocation.id,
      reference_origin_eq: 'printful',
    })
    return (
      existing ??
      cl.create(
        'packages',
        { name: 'Printful', length: 1, width: 1, height: 1, unit_of_length: 'cm', reference_origin: 'printful' },
        { stock_location: stockLocation },
      )
    )
  }

  /** Copies the packages Printful has sent. The parcel reference tells which ones are already there. */
  async function updateTracking(found: WithRelated, order: PrintfulOrder): Promise<void> {
    const { resource: shipment, related } = found
    const sent = order.shipments.filter(({ shipped_at }) => shipped_at)
    if (!sent.length) return

    const known = new Set(related(shipment, 'parcels').map(({ attributes }) => attributes.reference))
    const missing = sent.filter(({ id }) => !known.has(String(id)))
    if (missing.length) {
      const box = await printfulPackage(related(shipment, 'stock_location')[0]!)
      for (const parcel of missing) {
        await cl.create(
          'parcels',
          {
            ...weigh(parcel, order, found),
            tracking_number: parcel.tracking_number,
            reference: String(parcel.id),
            reference_origin: 'printful',
            metadata: { tracking_url: parcel.tracking_url, carrier: parcel.carrier },
          },
          { shipment, package: box },
        )
      }
    }
    // Printful archives finished orders
    if (order.status !== 'fulfilled' && order.status !== 'archived') return
    if (!['shipped', 'delivered'].includes(shipment.attributes.status)) await cl.update(shipment, { _ship: true })
    await save(shipment.id, `status = 'closed'`)
  }

  async function sync(shipmentId: string, status: string): Promise<void> {
    const found = await loadShipment(shipmentId)
    // A missing shipment can also mean lost permissions, so it never cancels anything
    if (!found) return
    if (isCanceled(found)) return cancelInPrintful(shipmentId)
    if (status === 'failed') return
    const { resource: shipment } = found
    try {
      const order = await pf.findOrder(shipmentId)
      const problem = order && printfulProblem(order)
      if (problem) {
        const error = safeMessage(new SubmissionError(problem), recipientOf(found))
        // Only a hold we placed is released later, so one the merchant placed stays
        if (status === 'submitted' && shipment.attributes.status === 'picking') {
          await cl.update(shipment, { _on_hold: true })
          await save(shipmentId, `status = 'held', error = $4`, [error])
        } else {
          await save(shipmentId, 'error = $4', [error])
        }
        return
      }
      if (status === 'held') {
        if (shipment.attributes.status === 'on_hold') await cl.update(shipment, { _picking: true })
        await save(shipmentId, `status = 'submitted', error = null`)
      }
      if (order) await updateTracking(found, order)
      await save(shipmentId, 'error = null')
    } catch (error) {
      if (!isRefusal(error)) throw error
      await save(shipmentId, 'error = $4', [`Tracking was not updated. ${safeMessage(error)}`])
    }
  }

  // shortcut: two requests per open order at every check, move to Printful webhooks when there are hundreds
  async function syncOpen(deadline: number): Promise<void> {
    // Least recently updated first, so a run cut short by its deadline does not always skip the same ones
    const { rows } = await db.query(
      `select shipment_id, status from submissions
       where organization = $1 and test = $2 and status in ('submitted', 'held', 'failed')
       order by updated_at`,
      await key(),
    )
    for (const { shipment_id, status } of rows) {
      if (Date.now() >= deadline) return
      await sync(shipment_id, status).catch((error) =>
        console.error(`Shipment ${shipment_id} was not updated: ${safeMessage(error)}`),
      )
    }
  }

  async function submit(shipmentId: string, attempts: number): Promise<void> {
    let order: PrintfulOrderInput | undefined
    try {
      const found = await loadShipment(shipmentId)
      if (found && isCanceled(found)) return await cancelInPrintful(shipmentId)
      if (found?.resource.attributes.status !== 'picking') {
        // Put on hold by the merchant, or deleted. If it returns to picking, discover() queues it again.
        await db.query('delete from submissions where organization = $1 and test = $2 and shipment_id = $3', [
          ...(await key()),
          shipmentId,
        ])
        return
      }
      order = toPrintfulOrder(found)
      const printfulOrderId = await sendToPrintful(order)
      await save(shipmentId, `status = 'submitted', printful_order_id = $4, error = null`, [printfulOrderId])
    } catch (error) {
      const message = safeMessage(error, order?.recipient)
      if (!(error instanceof SubmissionError) && !isRefusal(error) && attempts < MAX_ATTEMPTS) {
        await save(shipmentId, 'error = $4', [message])
        return
      }
      // Hold first: if this fails the row stays pending, and the next attempt gets here again
      await cl.update({ type: 'shipments', id: shipmentId }, { _on_hold: true })
      await save(shipmentId, `status = 'failed', error = $4`, [message])
    }
  }

  async function processDue(deadline = Infinity): Promise<void> {
    while (Date.now() < deadline) {
      const row = await claim()
      if (!row) return
      const { shipment_id, attempts } = row
      await submit(shipment_id, attempts).catch((error) =>
        console.error(`Shipment ${shipment_id} was not processed: ${safeMessage(error)}`),
      )
    }
  }

  return {
    /** Stops starting new work at the deadline; whatever is left waits for the next run. */
    async run(deadline = Infinity): Promise<void> {
      await discover()
      await processDue(deadline)
      await syncOpen(deadline)
    },

    async listProblems(): Promise<Problem[]> {
      const { rows } = await db.query(
        `select shipment_id as "shipmentId", shipment_number as "shipmentNumber", error,
           case status when 'failed' then 'retry' when 'cancel_refused' then 'dismiss' end as action
         from submissions
         where organization = $1 and test = $2
           and (status in ('failed', 'held', 'cancel_refused') or (status = 'submitted' and error is not null))
         order by updated_at desc`,
        await key(),
      )
      return rows
    },

    async dismiss(shipmentId: string): Promise<void> {
      const { rows } = await db.query(
        `update submissions set status = 'closed', updated_at = now()
         where organization = $1 and test = $2 and shipment_id = $3 and status = 'cancel_refused' returning 1`,
        [...(await key()), shipmentId],
      )
      if (!rows.length) throw new HttpError(409, 'This problem is no longer open')
    },

    async retry(shipmentId: string): Promise<void> {
      const values = [...(await key()), shipmentId]
      const failed = `organization = $1 and test = $2 and shipment_id = $3 and status = 'failed'`
      const { rows } = await db.query(`select 1 from submissions where ${failed}`, values)
      if (!rows.length) throw new HttpError(409, 'This order is no longer waiting for a retry')

      const shipment: Resource = await cl.fetchOne('shipments', shipmentId)
      if (shipment.attributes.status === 'on_hold') await cl.update(shipment, { _picking: true })
      await db.query(
        `update submissions set status = 'pending', attempts = 0, next_attempt_at = now() where ${failed}`,
        values,
      )
      await processDue()
    },
  }
}
