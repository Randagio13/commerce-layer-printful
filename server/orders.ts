import type { CommerceLayer, Resource, WithRelated } from './commerceLayer.ts'
import type { Printful, PrintfulOrder, PrintfulOrderInput, PrintfulPackage } from './printful.ts'
import { ApiError, HttpError } from './request.ts'

/** Kept in the shipment metadata, which is the only state the service has. */
export interface PrintfulState {
  /** Missing until the first attempt. `closed` is final: shipped, or a cancellation that is settled. */
  printful_status?: 'submitted' | 'failed' | 'held' | 'cancel_refused' | 'closed'
  printful_order_id?: number
  /** What the merchant must know, without customer data. */
  printful_error?: string | null
  /** Set whenever there is an error, so problems can be listed with one filter. */
  printful_problem?: boolean
}

export interface CheckResult {
  /** Pass it back to check the next batch; null when every open shipment was checked. */
  next: string | null
  errors: Array<{ shipmentId: string; message: string }>
}

const BATCH = 5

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

export function orders(cl: CommerceLayer, pf: Printful) {
  /** Writes the state, with an optional trigger in the same request so they cannot drift apart. */
  async function record(shipment: Resource, state: PrintfulState, trigger: Record<string, true> = {}): Promise<void> {
    const metadata = { ...shipment.attributes.metadata, ...state }
    metadata.printful_problem = metadata.printful_error != null
    shipment.attributes.metadata = metadata
    await cl.update(shipment, { metadata, ...trigger })
  }

  async function sendToPrintful(order: PrintfulOrderInput): Promise<number> {
    const existing = await pf.findOrder(order.external_id)
    if (existing?.status === 'canceled') throw new SubmissionError('This order was canceled in Printful')
    // Already confirmed by an earlier attempt
    if (existing && existing.status !== 'draft' && existing.status !== 'failed') return existing.id

    const draft = existing
      ? await pf.updateOrder(existing.id, order)
      : // A retried webhook can race this call: Printful refuses the second order with the same external_id
        await pf.createOrder(order).catch(async (error) => {
          const raced = isRefusal(error) && (await pf.findOrder(order.external_id))
          if (raced) return raced
          throw error
        })
    // Confirming charges the merchant, so test orders stay drafts
    if (await cl.isTest()) return draft.id
    if (draft.status !== 'draft' && draft.status !== 'failed') return draft.id
    const confirmed = await pf.confirmOrder(draft.id)
    if (confirmed.status === 'failed') {
      throw new SubmissionError(confirmed.error || 'Printful refused the order. Check your Printful payment method')
    }
    return confirmed.id
  }

  async function loadShipment(shipmentId: string): Promise<WithRelated | undefined> {
    const include = 'stock_line_items.sku,shipping_address,shipping_method,order,parcels,stock_location,shipping_category'
    try {
      return await cl.fetchWith('shipments', shipmentId, include)
    } catch (error) {
      // 403 too: Commerce Layer gives it for an ID made only of digits, like the external_id of an order not ours
      if (error instanceof ApiError && (error.status === 404 || error.status === 403)) return undefined
      throw error
    }
  }

  /** Temporary errors are thrown, so the caller (a webhook or Check now) can try again later. */
  async function submit(found: WithRelated): Promise<void> {
    const { resource: shipment } = found
    let order: PrintfulOrderInput | undefined
    try {
      order = toPrintfulOrder(found)
      const printfulOrderId = await sendToPrintful(order)
      await record(shipment, { printful_status: 'submitted', printful_order_id: printfulOrderId, printful_error: null })
    } catch (error) {
      if (!(error instanceof SubmissionError) && !isRefusal(error)) throw error
      await record(shipment, { printful_status: 'failed', printful_error: safeMessage(error, order?.recipient) }, {
        _on_hold: true,
      })
    }
  }

  async function cancelInPrintful(shipment: Resource): Promise<void> {
    const order = await pf.findOrder(shipment.id)
    // A failed order is neither produced nor charged
    if (order && order.status !== 'canceled' && order.status !== 'failed') {
      try {
        await pf.cancelOrder(order.id)
      } catch (error) {
        if (!isRefusal(error)) throw error
        await record(shipment, {
          printful_status: 'cancel_refused',
          printful_error: 'Canceled in Commerce Layer, but Printful refused to cancel it. It may still be produced and charged',
        })
        return
      }
    }
    await record(shipment, { printful_status: 'closed', printful_error: null })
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
    const shipped = ['shipped', 'delivered'].includes(shipment.attributes.status)
    await record(shipment, { printful_status: 'closed', printful_error: null }, shipped ? {} : { _ship: true })
  }

  /** Holds and releases the shipment as Printful stops and resumes the order, then copies tracking. */
  async function follow(found: WithRelated, status: PrintfulState['printful_status']): Promise<void> {
    const { resource: shipment } = found
    const order = await pf.findOrder(shipment.id)
    const problem = order && printfulProblem(order)
    if (problem) {
      const printful_error = safeMessage(new SubmissionError(problem), recipientOf(found))
      // Only a hold we placed is released later, so one the merchant placed stays
      if (status === 'submitted' && shipment.attributes.status === 'picking') {
        await record(shipment, { printful_status: 'held', printful_error }, { _on_hold: true })
      } else if (shipment.attributes.metadata?.printful_error !== printful_error) {
        await record(shipment, { printful_error })
      }
      return
    }
    if (status === 'held') {
      const release: Record<string, true> = shipment.attributes.status === 'on_hold' ? { _picking: true } : {}
      await record(shipment, { printful_status: 'submitted', printful_error: null }, release)
    } else if (shipment.attributes.metadata?.printful_error) {
      await record(shipment, { printful_error: null })
    }
    if (order) await updateTracking(found, order)
  }

  /** Brings one shipment in line with Printful, whatever triggered it. Safe to repeat. */
  async function sync(shipmentId: string): Promise<void> {
    const found = await loadShipment(shipmentId)
    // A missing shipment can also mean lost permissions, so it never cancels anything
    if (!found) return
    const { resource: shipment, related } = found
    // Webhooks report every shipment; only the ones of Printful SKUs are ours
    if (related(shipment, 'shipping_category')[0]?.attributes.code !== 'printful') return
    const status = (shipment.attributes.metadata as PrintfulState | undefined)?.printful_status
    if (status === 'closed' || status === 'cancel_refused') return
    if (isCanceled(found)) {
      // Never sent, so there is nothing to cancel
      if (status) await cancelInPrintful(shipment)
      return
    }
    if (!status || status === 'failed') {
      // Not paid yet, or put on hold: a failed one is sent again once the merchant moves it back to picking
      if (shipment.attributes.status === 'picking') await submit(found)
      return
    }
    await follow(found, status)
  }

  return {
    sync,

    /**
     * Syncs the next batch of open Printful shipments, in ID order, to recover what webhooks missed.
     * Small batches keep each request within the 50 external calls Cloudflare Workers Free allows.
     */
    // shortcut: lists every open shipment at each batch, keep a cursor in Commerce Layer if there are hundreds
    async checkNow(after = ''): Promise<CheckResult> {
      const printful = { shipping_category_code_eq: 'printful' }
      const lists = await Promise.all([
        cl.list('shipments', { ...printful, status_in: 'picking,on_hold' }),
        ...(['submitted', 'held'] as const).map((status) =>
          cl.list('shipments', {
            ...printful,
            status_eq: 'cancelled',
            metadata_jcont: JSON.stringify({ printful_status: status }),
          }),
        ),
      ])
      const ids = [...new Set(lists.flat().map(({ id }) => id))].filter((id) => id > after).sort()
      const batch = ids.slice(0, BATCH)
      const errors: CheckResult['errors'] = []
      for (const shipmentId of batch) {
        await sync(shipmentId).catch((error) => errors.push({ shipmentId, message: safeMessage(error) }))
      }
      return { next: ids.length > BATCH ? batch.at(-1)! : null, errors }
    },

    /**
     * Active markets whose inventory model does not split shipments. There an order mixing Printful
     * and other products gets one shipment, which Printful refuses for the lines it does not make.
     */
    async unsplitMarkets(): Promise<string[]> {
      const markets = await cl.list('markets', {
        inventory_model_strategy_not_eq: 'split_shipments',
        disabled_at_null: 'true',
      })
      return markets.map(({ attributes }) => attributes.name)
    },

    async listProblems(): Promise<Problem[]> {
      const shipments = await cl.list('shipments', {
        shipping_category_code_eq: 'printful',
        metadata_jcont: JSON.stringify({ printful_problem: true }),
      })
      return shipments.map(({ id, attributes }) => {
        const { printful_status, printful_error } = attributes.metadata as PrintfulState
        return {
          shipmentId: id,
          shipmentNumber: attributes.number,
          error: printful_error ?? '',
          action: printful_status === 'failed' ? 'retry' : printful_status === 'cancel_refused' ? 'dismiss' : null,
        }
      })
    },

    async dismiss(shipmentId: string): Promise<void> {
      const shipment = await cl.fetchOne('shipments', shipmentId)
      if (shipment.attributes.metadata?.printful_status !== 'cancel_refused') {
        throw new HttpError(409, 'This problem is no longer open')
      }
      await record(shipment, { printful_status: 'closed', printful_error: null })
    },

    /** Moving the shipment back to picking also fires the webhook; syncing here works without it. */
    async retry(shipmentId: string): Promise<void> {
      const shipment = await cl.fetchOne('shipments', shipmentId)
      if (shipment.attributes.metadata?.printful_status !== 'failed') {
        throw new HttpError(409, 'This order is no longer waiting for a retry')
      }
      if (shipment.attributes.status === 'on_hold') await cl.update(shipment, { _picking: true })
      await sync(shipmentId)
    },
  }
}
