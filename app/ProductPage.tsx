import {
  Alert,
  Avatar,
  Badge,
  Button,
  EmptyState,
  InputSimpleSelect,
  PageLayout,
  PageLoading,
  Section,
  Spacer,
  Table,
  Td,
  Text,
  Th,
  Tr,
  toast,
  useConfirmDialog,
} from '@commercelayer/app-elements'
import { useState } from 'react'
import { useLocation } from 'wouter'
import type { CatalogProduct, CatalogVariant, ImportResult, VariantCost } from '../server/catalog.ts'
import { useApi, useGet } from './api.ts'

interface PriceList {
  id: string
  name: string
  currency: string
}

/** An actionable state gets color; one that needs nothing stays gray. */
const statusBadge = {
  new: { label: 'To import', variant: 'primary' },
  linked: { label: 'Linked', variant: 'success-solid' },
  conflict: { label: 'Conflict', variant: 'warning-solid' },
  unavailable: { label: 'Unavailable', variant: 'secondary' },
} as const

const conflictNote = {
  existing_sku: 'This SKU code already exists in Commerce Layer.',
  linked_elsewhere: 'This SKU is already linked to another Printful variant.',
  duplicate_code: 'Another variant uses the same SKU code. Change it in Printful.',
}

const priceNote = {
  set: '',
  missing: 'Price will be imported',
  outdated: 'Retail price changed in Printful',
  currency_mismatch: 'Price not imported: different currency from the price list',
  no_retail_price: 'Price not imported: no retail price in Printful',
}

function noteFor({ status, conflict, priceStatus }: CatalogVariant): string {
  if (status === 'unavailable') return 'Ignored or not set up in Printful.'
  if (conflict) return conflictNote[conflict]
  // A new SKU always comes with its price: say it only when it is news
  if (status === 'new' && priceStatus === 'missing') return ''
  return priceStatus ? priceNote[priceStatus] : ''
}

interface Props {
  id: string
  /** The last price list chosen; ignored when it no longer exists. */
  savedPriceListId: string
  onPriceListChange: (id: string) => void
}

const PRINTFUL_DASHBOARD = 'https://www.printful.com/dashboard'

/** In the merchant's locale, like the rest of the Dashboard. */
const formatPrice = (amount: string | number, currency: string) =>
  new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(Number(amount))

const COUNTRY_KEY = 'printful:country'
/** The last country chosen, else the region of the browser language, such as IT for it-IT. */
const initialCountry = () => localStorage.getItem(COUNTRY_KEY) ?? new Intl.Locale(navigator.language).maximize().region ?? ''

/** Share of the retail price left after what Printful charges, before payment fees. */
function marginOf(retailPrice: string | null, cost: number | null | undefined): number | null {
  if (!retailPrice || cost == null || Number(retailPrice) <= 0) return null
  return Math.round(((Number(retailPrice) - cost) / Number(retailPrice)) * 100)
}

const isOutdated = ({ status, priceStatus }: CatalogVariant) => status === 'linked' && priceStatus === 'outdated'

/** Needs a SKU or a price that an import creates or updates. */
const isPending = (variant: CatalogVariant) =>
  variant.status === 'new' || (variant.status === 'linked' && variant.priceStatus === 'missing') || isOutdated(variant)

/** "27 to import · 1 linked": what this product still needs, in the order a merchant acts on it. */
function summaryOf(variants: CatalogVariant[]): string {
  const count = (test: (variant: CatalogVariant) => boolean) => variants.filter(test).length
  const conflicts = count(({ status }) => status === 'conflict')
  const changes = count(isOutdated)
  return ([
    [count((variant) => isPending(variant) && !isOutdated(variant)), 'to import'],
    [changes, changes === 1 ? 'price change' : 'price changes'],
    [conflicts, conflicts === 1 ? 'conflict' : 'conflicts'],
    [count((variant) => variant.status === 'linked' && !isPending(variant)), 'linked'],
    [count(({ status }) => status === 'unavailable'), 'unavailable'],
  ] as const)
    .filter(([total]) => total > 0)
    .map(([total, label]) => `${total} ${label}`)
    .join(' · ')
}

export function ProductPage({ id, savedPriceListId, onPriceListChange }: Props) {
  const call = useApi()
  const [, setLocation] = useLocation()
  const { data: priceLists, error: priceListsError, mutate: reloadPriceLists } = useGet<PriceList[]>('price-lists')
  const priceListId = priceLists?.some((list) => list.id === savedPriceListId) ? savedPriceListId : ''
  const { data: countries } = useGet<Array<{ code: string; name: string }>>('countries')
  const [savedCountry, setSavedCountry] = useState(initialCountry)
  const country = countries?.some(({ code }) => code === savedCountry) ? savedCountry : ''
  const { data: costs, error: costsError } = useGet<VariantCost[]>(country ? `products/${id}/costs?country=${country}` : null)
  const costOf = (variantId: number) => costs?.find((cost) => cost.variantId === variantId)
  // Waits for the price lists, so a deleted saved one is never asked for
  const { data: product, error, mutate } = useGet<CatalogProduct>(
    priceLists ? `products/${id}?priceListId=${priceListId}` : null,
  )
  const [importing, setImporting] = useState<string>()
  const [failed, setFailed] = useState<ImportResult['errors']>([])
  const [toLink, setToLink] = useState<CatalogVariant>()
  const { show: confirmLink, ConfirmDialog } = useConfirmDialog()

  const pending = product?.variants.filter(isPending)

  /** One batch per request, so no request makes too many API calls. With a variant, only that one. */
  async function runImport(variant?: CatalogVariant) {
    const total = variant ? 1 : (pending?.length ?? 0)
    const only = variant ? `&variantId=${variant.id}` : ''
    setImporting(`0 of ${total}`)
    try {
      const failures: ImportResult['errors'] = []
      let after: number | null = 0
      do {
        const { errors, next, ...updated }: ImportResult = await call(
          `products/${id}/import?priceListId=${priceListId}&after=${after}${only}`,
          'POST',
        )
        failures.push(...errors)
        after = next
        await mutate(updated, { revalidate: false })
        const left = updated.variants.filter((item) => isPending(item) && (!variant || item.id === variant.id))
        setImporting(`${total - left.length} of ${total}`)
      } while (after)
      setFailed(failures)
      if (failures.length === 0) toast(variant ? `${variant.skuCode} imported` : 'Import completed', { type: 'success' })
    } catch (cause) {
      toast((cause as Error).message, { type: 'error' })
      await mutate()
    } finally {
      setImporting(undefined)
    }
  }

  async function link(variant: CatalogVariant) {
    try {
      await call(`products/${id}/variants/${variant.id}/link`, 'POST')
      toast(`${variant.skuCode} linked`, { type: 'success' })
    } catch (cause) {
      toast((cause as Error).message, { type: 'error' })
    }
    await mutate()
  }

  const loadError = error ?? priceListsError
  if (!loadError && (!product || !priceLists)) return <PageLoading />
  return (
    <PageLayout
      title={product?.name ?? 'Product'}
      navigationButton={{
        label: 'Catalog',
        // Leaving would hide the progress of an import that keeps running
        onClick: () => (importing ? toast('Wait for the import to finish') : setLocation('/')),
      }}
      toolbar={{
        buttons: [
          {
            label: 'Open Printful',
            variant: 'secondary',
            size: 'small',
            onClick: () => window.open(PRINTFUL_DASHBOARD, '_blank', 'noopener'),
          },
        ],
      }}
    >
      {loadError || !product || !priceLists ? (
        <EmptyState
          title="This product could not be loaded"
          description={loadError?.message}
          action={
            <Button
              onClick={() => {
                void reloadPriceLists()
                void mutate()
              }}
            >
              Try again
            </Button>
          }
        />
      ) : (
        <>
          <InputSimpleSelect
            id="price-list"
            label="Price list"
            hint={{
              text: priceListId
                ? 'Printful retail prices go here, and follow their changes in Printful.'
                : 'Choose a price list to import: Printful retail prices go there, and follow their changes in Printful.',
            }}
            value={priceListId}
            disabled={importing != null}
            onChange={(event) => onPriceListChange(event.currentTarget.value)}
            options={[
              { value: '', label: 'Select a price list' },
              ...priceLists.map(({ id, name, currency }) => ({ value: id, label: `${name} (${currency})` })),
            ]}
          />
          <Spacer top="6">
            <InputSimpleSelect
              id="country"
              label="Estimate costs for"
              hint={{
                text: costsError
                  ? `Costs could not be loaded: ${costsError.message}`
                  : 'Only for cost and margin: what Printful charges to make and send one item there, tax included. The price customers pay in each country comes from its price list in Commerce Layer.',
              }}
              value={country}
              disabled={!countries}
              onChange={(event) => {
                localStorage.setItem(COUNTRY_KEY, event.currentTarget.value)
                setSavedCountry(event.currentTarget.value)
              }}
              options={[
                { value: '', label: countries ? 'Select a country' : 'Loading countries…' },
                ...(countries ?? []).map(({ code, name }) => ({ value: code, label: name })),
              ]}
            />
          </Spacer>
          <Spacer top="6" bottom="14">
            <Button onClick={() => runImport()} disabled={importing != null || !priceListId || !pending?.length}>
              {importing
                ? `Importing ${importing}…`
                : pending?.length && pending.every(isOutdated)
                  ? `Update ${pending.length === 1 ? '1 price' : `${pending.length} prices`}`
                  : pending?.length
                  ? `Import ${pending.length === 1 ? '1 variant' : `${pending.length} variants`}`
                  : 'Nothing to import'}
            </Button>
            <div aria-live="polite" className="sr-only">
              {importing ? `Importing ${importing}` : ''}
            </div>
          </Spacer>
          {failed.length > 0 && (
            <Spacer bottom="14">
              <Alert status="error">
                {failed.map(({ variantId, message }) => (
                  <div key={variantId}>
                    {product.variants.find((variant) => variant.id === variantId)?.skuCode}: {message}
                  </div>
                ))}
              </Alert>
            </Spacer>
          )}
          <Section title="Variants">
            <Spacer bottom="4">
              <Text size="small" variant="info">
                {summaryOf(product.variants)}
              </Text>
            </Spacer>
            <Table
              thead={
                <Tr>
                  <Th>Variant</Th>
                  <Th>Retail price</Th>
                  <Th>{countries?.find(({ code }) => code === country)?.name ?? ''} margin</Th>
                  <Th>Status</Th>
                  <Th>
                    <span className="sr-only">Action</span>
                  </Th>
                </Tr>
              }
              tbody={product.variants.map((variant) => (
                <Tr key={variant.id}>
                  <Td>
                    <div className="flex items-center gap-3">
                      <Avatar src={variant.imageUrl ?? null} alt="" size="small" className="shrink-0" />
                      <div>
                        <Text tag="div" weight="semibold">
                          {/* Every variant repeats the product name: show what tells them apart */}
                          {variant.name.replace(`${product.name} / `, '')}
                        </Text>
                        <Text tag="div" size="small" variant="info">
                          {variant.skuCode}
                        </Text>
                      </div>
                    </div>
                  </Td>
                  <Td className="whitespace-nowrap">
                    {variant.retailPrice ? formatPrice(variant.retailPrice, variant.currency) : '-'}
                  </Td>
                  <Td>
                    {(() => {
                      if (!country) return '-'
                      if (!costs) return '…'
                      const cost = costOf(variant.id)
                      if (cost?.cost == null) return 'Not available'
                      const margin = marginOf(variant.retailPrice, cost.cost)
                      return (
                        <>
                          {margin != null && (
                            <Text tag="div" weight="semibold" variant={margin < 0 ? 'danger' : undefined}>
                              {margin}%
                            </Text>
                          )}
                          <Text tag="div" size="small" variant="info" className="whitespace-nowrap">
                            {formatPrice(cost.cost, variant.currency)} cost
                          </Text>
                          {cost.oneTime > 0 && (
                            <Text tag="div" size="small" variant="info" className="whitespace-nowrap">
                              + {formatPrice(cost.oneTime, variant.currency)} once
                            </Text>
                          )}
                        </>
                      )
                    })()}
                  </Td>
                  <Td>
                    <div className="whitespace-nowrap">
                      <Badge variant={statusBadge[variant.status].variant}>{statusBadge[variant.status].label}</Badge>
                    </div>
                    <Text tag="div" size="small" variant="info">
                      {noteFor(variant)}
                    </Text>
                  </Td>
                  <Td className="text-right whitespace-nowrap">
                    {/* Without a price list there is nothing to import into, so no action is offered */}
                    {priceListId && isPending(variant) && (
                      <Button
                        variant="secondary"
                        size="mini"
                        disabled={importing != null}
                        aria-label={`${isOutdated(variant) ? 'Update price of' : 'Import'} ${variant.skuCode}`}
                        onClick={() => runImport(variant)}
                      >
                        {variant.status === 'new' ? 'Import' : isOutdated(variant) ? 'Update price' : 'Import price'}
                      </Button>
                    )}
                    {variant.status === 'conflict' && variant.conflict !== 'duplicate_code' && (
                      <Button
                        variant="secondary"
                        size="mini"
                        disabled={importing != null}
                        aria-label={`Link existing SKU ${variant.skuCode}`}
                        onClick={() => {
                          setToLink(variant)
                          confirmLink()
                        }}
                      >
                        Link SKU
                      </Button>
                    )}
                  </Td>
                </Tr>
              ))}
            />
          </Section>
          {toLink && (
            <ConfirmDialog
              icon="warning"
              title={`Link ${toLink.skuCode} to Printful?`}
              description={
                toLink.conflict === 'linked_elsewhere'
                  ? 'This SKU will stop being fulfilled by its current Printful variant and will use this one instead.'
                  : 'Printful will fulfill this SKU from now on. It moves to the Printful shipping category, so check that its shipping methods still apply.'
              }
              confirm={{ label: 'Link SKU', variant: 'primary', onClick: () => link(toLink) }}
            />
          )}
        </>
      )}
    </PageLayout>
  )
}
