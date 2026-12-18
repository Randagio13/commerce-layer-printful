import type { CommerceLayer, Resource } from './commerceLayer.ts'
import type { Printful, PrintfulVariant } from './printful.ts'
import { ApiError, HttpError } from './request.ts'

/**
 * - `new`: no Commerce Layer SKU yet, an import creates it
 * - `linked`: a SKU is mapped to this Printful variant
 * - `conflict`: the SKU code is taken, the merchant must link it explicitly
 * - `unavailable`: ignored or without print files in Printful, it cannot be fulfilled
 */
export type VariantStatus = 'new' | 'linked' | 'conflict' | 'unavailable'
export type ConflictReason = 'existing_sku' | 'linked_elsewhere' | 'duplicate_code'
/** `missing` is the only status that makes an import write a price. */
export type PriceStatus = 'set' | 'missing' | 'currency_mismatch' | 'no_retail_price'

export interface CatalogVariant {
  id: number
  name: string
  skuCode: string
  imageUrl?: string
  retailPrice: string | null
  currency: string
  status: VariantStatus
  conflict?: ConflictReason
  priceStatus?: PriceStatus
}

export interface CatalogProduct {
  id: number
  name: string
  variants: CatalogVariant[]
}

export interface ImportResult extends CatalogProduct {
  errors: Array<{ variantId: number; message: string }>
  /** Pass it back as `after` to import the next batch; null when this was the last one. */
  next: number | null
}

/** About 20 writes, so a request stays well within the 50 external calls Cloudflare Workers Free allows. */
const IMPORT_BATCH = 10

type LoadedVariant = CatalogVariant & { sku?: Resource }

const codeOf = (variant: PrintfulVariant) => variant.sku || `PRINTFUL-${variant.id}`

function toCents(amount: string, currency: string): number {
  const digits = new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits ?? 2
  return Math.round(Number(amount) * 10 ** digits)
}

function chunk<T>(items: T[], size: number): T[][] {
  return Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size))
}

export type Catalog = ReturnType<typeof catalog>

export function catalog(cl: CommerceLayer, pf: Printful) {
  async function findSkus(productId: number, codes: string[]): Promise<Resource[]> {
    // The mapping lives in the SKU metadata, so it is found even after the merchant renames the code.
    const found = await cl.list('skus', { metadata_jcont: JSON.stringify({ printful_product_id: productId }) })
    for (const some of chunk(codes, 25)) found.push(...(await cl.list('skus', { code_in: some.join(',') })))
    return found
  }

  async function load(productId: number, priceListId?: string) {
    const { product, variants } = await pf.getProduct(productId)
    const skus = await findSkus(productId, variants.map(codeOf))
    const seenCodes = new Set<string>()

    const loaded = variants.map((variant): LoadedVariant => {
      const code = codeOf(variant)
      const base = {
        id: variant.id,
        name: variant.name,
        skuCode: code,
        // The mockup of this variant. The product thumbnail is shared by all colors and can be unreachable.
        imageUrl: variant.files.find(({ type }) => type === 'preview')?.preview_url ?? undefined,
        retailPrice: variant.retail_price,
        currency: variant.currency,
      }
      if (!variant.synced || variant.is_ignored) return { ...base, status: 'unavailable' }

      const linked = skus.find((sku) => Number(sku.attributes.metadata?.printful_variant_id) === variant.id)
      if (linked) return { ...base, skuCode: linked.attributes.code, status: 'linked', sku: linked }

      const sku = skus.find((candidate) => candidate.attributes.code === code)
      if (sku) {
        const conflict = sku.attributes.metadata?.printful_variant_id ? 'linked_elsewhere' : 'existing_sku'
        return { ...base, status: 'conflict', conflict, sku }
      }
      if (seenCodes.has(code)) return { ...base, status: 'conflict', conflict: 'duplicate_code' }
      seenCodes.add(code)
      return { ...base, status: 'new' }
    })

    if (priceListId) {
      const priceList = await cl.fetchOne('price_lists', priceListId)
      const priced = new Set<string>()
      const linkedCodes = loaded.filter(({ status }) => status === 'linked').map(({ skuCode }) => skuCode)
      for (const some of chunk(linkedCodes, 25)) {
        const prices = await cl.list('prices', { sku_code_in: some.join(','), price_list_id_eq: priceListId })
        for (const price of prices) priced.add(price.attributes.sku_code)
      }
      for (const variant of loaded) {
        if (variant.status !== 'new' && variant.status !== 'linked') continue
        if (variant.status === 'linked' && priced.has(variant.skuCode)) variant.priceStatus = 'set'
        else if (!variant.retailPrice) variant.priceStatus = 'no_retail_price'
        else if (variant.currency !== priceList.attributes.currency_code) variant.priceStatus = 'currency_mismatch'
        else variant.priceStatus = 'missing'
      }
    }
    return { product, variants: loaded }
  }

  async function printfulCategory(): Promise<Resource> {
    const [existing] = await cl.list('shipping_categories', { code_eq: 'printful' })
    return existing ?? cl.create('shipping_categories', { name: 'Printful', code: 'printful' })
  }

  async function getProduct(productId: number, priceListId?: string): Promise<CatalogProduct> {
    const { product, variants } = await load(productId, priceListId)
    return { id: product.id, name: product.name, variants: variants.map(({ sku, ...variant }) => variant) }
  }

  return {
    /** With the number of variants already imported, from one list of the Printful SKUs. */
    async listProducts() {
      const [products, skus] = await Promise.all([
        pf.listProducts(),
        cl.list('skus', { shipping_category_code_eq: 'printful' }),
      ])
      const imported = (productId: number) =>
        skus.filter(({ attributes }) => Number(attributes.metadata?.printful_product_id) === productId).length
      return products.map(({ id, name, variants, thumbnail_url }) => ({
        id,
        name,
        variants,
        imported: imported(id),
        thumbnailUrl: thumbnail_url,
      }))
    },

    listPriceLists: async () =>
      (await cl.list('price_lists')).map(({ id, attributes }) => ({
        id,
        name: attributes.name as string,
        currency: attributes.currency_code as string,
      })),

    getProduct,

    /**
     * Imports the next batch of variants after `after`, in ID order. It creates only what is missing,
     * so running it again after a failure resumes it, and a refused variant is skipped by the next batch.
     * With `variantId`, only that variant.
     */
    async importProduct(productId: number, priceListId: string, after = 0, variantId?: number): Promise<ImportResult> {
      const { variants } = await load(productId, priceListId)
      const pending = variants
        .filter(({ id }) => id > after && (variantId === undefined || id === variantId))
        .filter(({ status, priceStatus }) => status === 'new' || (status === 'linked' && priceStatus === 'missing'))
        .sort((a, b) => a.id - b.id)
      const batch = pending.slice(0, IMPORT_BATCH)
      const category = await printfulCategory()
      const errors: ImportResult['errors'] = []

      for (const variant of batch) {
        try {
          const sku =
            variant.sku ??
            (await cl.create(
              'skus',
              {
                code: variant.skuCode,
                name: variant.name,
                image_url: variant.imageUrl,
                do_not_track: true,
                metadata: { printful_variant_id: variant.id, printful_product_id: productId },
              },
              { shipping_category: category },
            ))
          if (variant.priceStatus === 'missing') {
            const amount_cents = toCents(variant.retailPrice!, variant.currency)
            await cl.create('prices', { amount_cents }, { sku, price_list: { type: 'price_lists', id: priceListId } })
          }
        } catch (error) {
          // One refused variant must not block the others
          if (!(error instanceof ApiError) || error.status !== 422) throw error
          errors.push({ variantId: variant.id, message: error.message })
        }
      }
      const next = pending.length > IMPORT_BATCH ? batch.at(-1)!.id : null
      return { ...(await getProduct(productId, priceListId)), errors, next }
    },

    async linkVariant(productId: number, variantId: number): Promise<void> {
      const { variants } = await load(productId)
      const variant = variants.find(({ id }) => id === variantId)
      if (variant?.status !== 'conflict' || !variant.sku) {
        throw new HttpError(409, 'This variant has no existing SKU to link')
      }
      await cl.update(
        variant.sku,
        {
          metadata: {
            ...variant.sku.attributes.metadata,
            printful_variant_id: variantId,
            printful_product_id: productId,
          },
        },
        { shipping_category: await printfulCategory() },
      )
    },
  }
}
