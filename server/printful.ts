import { ApiError, request } from './request.ts'

export interface PrintfulProduct {
  id: number
  name: string
  variants: number
  thumbnail_url: string | null
}

export interface PrintfulVariant {
  id: number
  name: string
  sku: string | null
  retail_price: string | null
  currency: string
  synced: boolean
  is_ignored: boolean
  files: Array<{ type: string; preview_url: string | null }>
}

export interface PrintfulOrderInput {
  external_id: string
  shipping: string
  recipient: Record<string, string | null | undefined>
  items: Array<{ sync_variant_id: number; quantity: number }>
}

export interface PrintfulOrder {
  id: number
  status: string
  error: string | null
  items: Array<{ id: number; sync_variant_id: number }>
  shipments: PrintfulPackage[]
}

/** Printful calls it a shipment, Commerce Layer a parcel. */
export interface PrintfulPackage {
  id: number
  carrier: string
  tracking_number: string | null
  tracking_url: string | null
  shipped_at: number | null
  items: Array<{ item_id: number; quantity: number }>
}

export type Printful = ReturnType<typeof printful>

export function printful({ token, storeId }: { token: string; storeId?: string }) {
  const call = (path: string, method?: string, body?: unknown) =>
    request(`https://api.printful.com${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        ...(storeId && { 'X-PF-Store-Id': storeId }),
      },
      body,
    })

  return {
    async listProducts(): Promise<PrintfulProduct[]> {
      const products: PrintfulProduct[] = []
      for (let total = 1; products.length < total; ) {
        const { result, paging } = await call(`/store/products?limit=100&offset=${products.length}`)
        if (!result.length) break
        products.push(...result)
        total = paging.total
      }
      return products
    },

    async getProduct(id: number): Promise<{ product: PrintfulProduct; variants: PrintfulVariant[] }> {
      const { result } = await call(`/store/products/${id}`)
      return { product: result.sync_product, variants: result.sync_variants }
    },

    async findOrder(externalId: string): Promise<PrintfulOrder | undefined> {
      try {
        return (await call(`/orders/@${externalId}`)).result
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) return undefined
        throw error
      }
    },

    /** Creates a draft, which is not charged until confirmOrder(). */
    createOrder: async (order: PrintfulOrderInput): Promise<PrintfulOrder> =>
      (await call('/orders?confirm=false', 'POST', order)).result,

    updateOrder: async (id: number, order: PrintfulOrderInput): Promise<PrintfulOrder> =>
      (await call(`/orders/${id}?confirm=false`, 'PUT', order)).result,

    /** Charges the merchant and starts production. */
    confirmOrder: async (id: number): Promise<PrintfulOrder> => (await call(`/orders/${id}/confirm`, 'POST')).result,

    /** The store has one webhook address; null when none is set. */
    webhookUrl: async (): Promise<string | null> => (await call('/webhooks')).result?.url ?? null,

    /** Replaces the store's webhook address and events. */
    setWebhook: async (url: string, types: string[]): Promise<void> => {
      await call('/webhooks', 'POST', { url, types })
    },

    /** Refused once production has started. */
    cancelOrder: async (id: number): Promise<void> => {
      await call(`/orders/${id}`, 'DELETE')
    },
  }
}
