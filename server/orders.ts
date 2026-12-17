import type { CommerceLayer, Resource, WithRelated } from './commerceLayer.ts'
import type { Db } from './db.ts'
import type { Printful, PrintfulOrderInput } from './printful.ts'
import { ApiError, HttpError } from './request.ts'

const MAX_ATTEMPTS = 5

/** The merchant has to fix something, so trying again would not help. */
class SubmissionError extends Error {}

export interface Problem {
  shipmentId: string
  shipmentNumber: string
  error: string
}

export type Orders = ReturnType<typeof orders>

function toPrintfulOrder({ resource: shipment, related }: WithRelated): PrintfulOrderInput {
  const [address] = related(shipment, 'shipping_address')
  const [order] = related(shipment, 'order')
  const [method] = related(shipment, 'shipping_method')
  if (!address) throw new SubmissionError('The shipment has no shipping address')

  const items = related(shipment, 'stock_line_items').map((line) => {
    const [sku] = related(line, 'sku')
    const variantId = Number(sku?.attributes.metadata?.printful_variant_id)
    if (!variantId) {
      throw new SubmissionError(`SKU ${line.attributes.sku_code} is not linked to a Printful variant`)
    }
    return { sync_variant_id: variantId, quantity: line.attributes.quantity as number }
  })
  if (!items.length) throw new SubmissionError('The shipment has no items')

  const { first_name, last_name, company, line_1, line_2, city, state_code, country_code, zip_code, phone } =
    address.attributes
  return {
    external_id: shipment.id,
    // shortcut: set printful_shipping in the shipping method metadata, until the setup screen has the mapping
    shipping: method?.attributes.metadata?.printful_shipping ?? 'STANDARD',
    recipient: {
      name: [first_name, last_name].filter(Boolean).join(' ') || company,
      company,
      address1: line_1,
      address2: line_2,
      city,
      state_code,
      country_code,
      zip: zip_code,
      phone,
      email: order?.attributes.customer_email,
    },
    items,
  }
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

  async function submit(shipmentId: string, attempts: number): Promise<void> {
    const save = async (assignments: string, values: unknown[] = []) =>
      db.query(
        `update submissions set ${assignments}, updated_at = now()
         where organization = $1 and test = $2 and shipment_id = $3`,
        [...(await key()), shipmentId, ...values],
      )

    let order: PrintfulOrderInput | undefined
    try {
      const found = await cl
        .fetchWith('shipments', shipmentId, 'stock_line_items.sku,shipping_address,shipping_method,order')
        .catch((error) => {
          if (error instanceof ApiError && error.status === 404) return undefined
          throw error
        })
      if (found?.resource.attributes.status !== 'picking') {
        // Canceled or put on hold by the merchant. If it returns to picking, discover() queues it again.
        await db.query('delete from submissions where organization = $1 and test = $2 and shipment_id = $3', [
          ...(await key()),
          shipmentId,
        ])
        return
      }
      order = toPrintfulOrder(found)
      const printfulOrderId = await sendToPrintful(order)
      await save(`status = 'submitted', printful_order_id = $4, error = null`, [printfulOrderId])
    } catch (error) {
      const message = safeMessage(error, order?.recipient)
      const refused = error instanceof ApiError && (error.status === 400 || error.status === 422)
      if (!(error instanceof SubmissionError) && !refused && attempts < MAX_ATTEMPTS) {
        await save('error = $4', [message])
        return
      }
      // Hold first: if this fails the row stays pending, and the next attempt gets here again
      await cl.update({ type: 'shipments', id: shipmentId }, { _on_hold: true })
      await save(`status = 'failed', error = $4`, [message])
    }
  }

  async function processDue(): Promise<void> {
    for (let row = await claim(); row; row = await claim()) {
      const { shipment_id, attempts } = row
      await submit(shipment_id, attempts).catch((error) =>
        console.error(`Shipment ${shipment_id} was not processed: ${safeMessage(error)}`),
      )
    }
  }

  return {
    async run(): Promise<void> {
      await discover()
      await processDue()
    },

    async listProblems(): Promise<Problem[]> {
      const { rows } = await db.query(
        `select shipment_id as "shipmentId", shipment_number as "shipmentNumber", error from submissions
         where organization = $1 and test = $2 and status = 'failed' order by updated_at desc`,
        await key(),
      )
      return rows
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
