import type { CommerceLayer, Resource } from './commerceLayer.ts'
import type { Printful, PrintfulCosts, PrintfulVariant } from './printful.ts'
import { ApiError, HttpError } from './request.ts'

/**
 * - `new`: no Commerce Layer SKU yet, an import creates it
 * - `linked`: a SKU is mapped to this Printful variant
 * - `conflict`: the SKU code is taken, the merchant must link it explicitly
 * - `unavailable`: ignored or without print files in Printful, it cannot be fulfilled
 */
export type VariantStatus = 'new' | 'linked' | 'conflict' | 'unavailable'
export type ConflictReason = 'existing_sku' | 'linked_elsewhere' | 'duplicate_code'
/** `missing` and `outdated` make an import write the Printful retail price. */
export type PriceStatus = 'set' | 'missing' | 'outdated' | 'currency_mismatch' | 'no_retail_price'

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

/** In the Printful store currency; null when Printful could not estimate it. */
export interface VariantCost {
  variantId: number
  cost: number | null
  oneTime: number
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
/** One write each: with the reads, about 40 external calls, under the same 50. */
const PRICE_BATCH = 30

type LoadedVariant = CatalogVariant & { sku?: Resource; price?: Resource }

const codeOf = (variant: PrintfulVariant) => variant.sku || `PRINTFUL-${variant.id}`

function toCents(amount: string, currency: string): number {
  const digits = new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits ?? 2
  return Math.round(Number(amount) * 10 ** digits)
}

/** Marks a price as kept in step with the Printful retail price; others are never overwritten. */
const priceMark = (productId: number, variantId: number) => ({ printful_product_id: productId, printful_variant_id: variantId })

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
      const priced = new Map<string, Resource>()
      const linkedCodes = loaded.filter(({ status }) => status === 'linked').map(({ skuCode }) => skuCode)
      for (const some of chunk(linkedCodes, 25)) {
        const prices = await cl.list('prices', { sku_code_in: some.join(','), price_list_id_eq: priceListId })
        for (const price of prices) priced.set(price.attributes.sku_code, price)
      }
      for (const variant of loaded) {
        if (variant.status !== 'new' && variant.status !== 'linked') continue
        const price = variant.status === 'linked' ? priced.get(variant.skuCode) : undefined
        if (!variant.retailPrice) variant.priceStatus = price ? 'set' : 'no_retail_price'
        else if (variant.currency !== priceList.attributes.currency_code) {
          variant.priceStatus = price ? 'set' : 'currency_mismatch'
        } else if (!price) variant.priceStatus = 'missing'
        else {
          variant.price = price
          const current = price.attributes.amount_cents === toCents(variant.retailPrice, variant.currency)
          variant.priceStatus = current ? 'set' : 'outdated'
        }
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
    return { id: product.id, name: product.name, variants: variants.map(({ sku, price, ...variant }) => variant) }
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
        .filter(
          ({ status, priceStatus }) =>
            status === 'new' || (status === 'linked' && (priceStatus === 'missing' || priceStatus === 'outdated')),
        )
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
          const amount_cents = toCents(variant.retailPrice!, variant.currency)
          const metadata = priceMark(productId, variant.id)
          if (variant.priceStatus === 'missing') {
            await cl.create('prices', { amount_cents, metadata }, { sku, price_list: { type: 'price_lists', id: priceListId } })
          } else if (variant.priceStatus === 'outdated') {
            await cl.update(variant.price!, { amount_cents, metadata: { ...variant.price!.attributes.metadata, ...metadata } })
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

    /**
     * Brings the prices the app keeps for this product in step with the Printful retail prices,
     * at most one batch per call. Returns how many are still to update: call it again for those.
     */
    async syncPrices(productId: number): Promise<number> {
      const prices = await cl.list('prices', { metadata_jcont: JSON.stringify({ printful_product_id: productId }) })
      if (prices.length === 0) return 0
      const { variants } = await pf.getProduct(productId)
      const outdated = prices.flatMap((price) => {
        const variant = variants.find(({ id }) => id === Number(price.attributes.metadata?.printful_variant_id))
        if (!variant?.retail_price || variant.currency !== price.attributes.currency_code) return []
        const amount_cents = toCents(variant.retail_price, variant.currency)
        return price.attributes.amount_cents === amount_cents ? [] : [{ price, amount_cents }]
      })
      for (const { price, amount_cents } of outdated.slice(0, PRICE_BATCH)) await cl.update(price, { amount_cents })
      return Math.max(0, outdated.length - PRICE_BATCH)
    },

    /** Countries Printful can estimate without a state and ZIP code. */
    async listCountries() {
      // shortcut: US, CA, AU, BR and JP need a matching state and ZIP code; add them with a real address per state
      return (await pf.countries()).filter(({ states }) => !states).map(({ code, name }) => ({ code, name }))
    },

    /**
     * What Printful charges for one item of each variant sent to the country: production, shipping and tax.
     * Variants with the same catalog price and print files cost the same, so each group costs one estimate.
     */
    async getCosts(productId: number, countryCode: string): Promise<VariantCost[]> {
      const { variants } = await pf.getProduct(productId)
      const catalogIds = [...new Set(variants.map(({ product }) => product.product_id))]
      const prices = new Map(
        (await Promise.all(catalogIds.map((id) => pf.catalogPrices(id)))).flatMap((byVariant) => [...byVariant]),
      )
      const keyOf = (variant: PrintfulVariant) =>
        `${prices.get(variant.variant_id)}|${variant.files.map(({ type }) => type).sort().join(',')}`
      const groups = new Map<string, Promise<PrintfulCosts | null>>()
      for (const variant of variants) {
        const key = keyOf(variant)
        if (!groups.has(key)) {
          // A variant Printful cannot send there must not hide the cost of the others
          groups.set(key, pf.estimateCosts(countryCode, variant.id).catch(() => null))
        }
      }
      return Promise.all(
        variants.map(async ({ id }, index) => {
          const costs = await groups.get(keyOf(variants[index]!))!
          if (!costs) return { variantId: id, cost: null, oneTime: 0 }
          // The total taxes the one-time digitization too: move its share of the tax with it
          const taxes = costs.vat + costs.tax
          const oneTime = costs.digitization * (1 + taxes / (costs.total - taxes))
          const cents = (amount: number) => Math.round(amount * 100) / 100
          return { variantId: id, cost: cents(costs.total - oneTime), oneTime: cents(oneTime) }
        }),
      )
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
