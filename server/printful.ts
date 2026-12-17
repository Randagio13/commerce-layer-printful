import { request } from './request.ts'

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

export type Printful = ReturnType<typeof printful>

export function printful({ token, storeId }: { token: string; storeId?: string }) {
  const get = (path: string) =>
    request(`https://api.printful.com${path}`, {
      headers: { Authorization: `Bearer ${token}`, ...(storeId && { 'X-PF-Store-Id': storeId }) },
    })

  return {
    async listProducts(): Promise<PrintfulProduct[]> {
      const products: PrintfulProduct[] = []
      for (let total = 1; products.length < total; ) {
        const { result, paging } = await get(`/store/products?limit=100&offset=${products.length}`)
        if (!result.length) break
        products.push(...result)
        total = paging.total
      }
      return products
    },

    async getProduct(id: number): Promise<{ product: PrintfulProduct; variants: PrintfulVariant[] }> {
      const { result } = await get(`/store/products/${id}`)
      return { product: result.sync_product, variants: result.sync_variants }
    },
  }
}
