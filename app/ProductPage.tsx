import {
  Alert,
  Badge,
  Button,
  InputSimpleSelect,
  PageLayout,
  Section,
  Spacer,
  Spinner,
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
import type { CatalogProduct, CatalogVariant, ImportResult } from '../server/catalog.ts'
import { useApi, useGet } from './api.ts'

interface PriceList {
  id: string
  name: string
  currency: string
}

const statusBadge = {
  new: { label: 'To import', variant: 'secondary' },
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
  currency_mismatch: 'Price not imported: different currency from the price list',
  no_retail_price: 'Price not imported: no retail price in Printful',
}

function noteFor({ status, conflict, priceStatus }: CatalogVariant): string {
  if (status === 'unavailable') return 'Ignored or not set up in Printful.'
  if (conflict) return conflictNote[conflict]
  return priceStatus ? priceNote[priceStatus] : ''
}

interface Props {
  id: string
  priceListId: string
  onPriceListChange: (id: string) => void
}

/** Needs a SKU or a price that an import creates. */
const isPending = ({ status, priceStatus }: CatalogVariant) =>
  status === 'new' || (status === 'linked' && priceStatus === 'missing')

export function ProductPage({ id, priceListId, onPriceListChange }: Props) {
  const call = useApi()
  const [, setLocation] = useLocation()
  const { data: priceLists, error: priceListsError } = useGet<PriceList[]>('price-lists')
  const { data: product, error, mutate } = useGet<CatalogProduct>(`products/${id}?priceListId=${priceListId}`)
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
  return (
    <PageLayout
      title={product?.name ?? 'Product'}
      navigationButton={{ label: 'Catalog', onClick: () => setLocation('/') }}
    >
      {loadError ? (
        <Alert status="error">{loadError.message}</Alert>
      ) : !product || !priceLists ? (
        <Spinner />
      ) : (
        <>
          <InputSimpleSelect
            id="price-list"
            label="Price list"
            hint={{ text: 'Printful retail prices go here. Existing prices are never changed.' }}
            value={priceListId}
            disabled={importing != null}
            onChange={(event) => onPriceListChange(event.currentTarget.value)}
            options={[
              { value: '', label: 'Select a price list' },
              ...priceLists.map(({ id, name, currency }) => ({ value: id, label: `${name} (${currency})` })),
            ]}
          />
          <Spacer top="6" bottom="14">
            <Button onClick={() => runImport()} disabled={importing != null || !priceListId || !pending?.length}>
              {importing
                ? `Importing ${importing}...`
                : pending?.length
                  ? `Import ${pending.length === 1 ? '1 variant' : `${pending.length} variants`}`
                  : 'Nothing to import'}
            </Button>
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
            <Table
              thead={
                <Tr>
                  <Th>Variant</Th>
                  <Th>Retail price</Th>
                  <Th>Status</Th>
                </Tr>
              }
              tbody={product.variants.map((variant) => (
                <Tr key={variant.id}>
                  <Td>
                    <Text tag="div" weight="semibold">
                      {variant.name}
                    </Text>
                    <Text tag="div" size="small" variant="info">
                      {variant.skuCode}
                    </Text>
                  </Td>
                  <Td>{variant.retailPrice ? `${variant.retailPrice} ${variant.currency}` : '-'}</Td>
                  <Td>
                    <Badge variant={statusBadge[variant.status].variant}>{statusBadge[variant.status].label}</Badge>
                    <Text tag="div" size="small" variant="info">
                      {noteFor(variant)}
                    </Text>
                    {isPending(variant) && (
                      <Button
                        variant="link"
                        disabled={importing != null || !priceListId}
                        onClick={() => runImport(variant)}
                      >
                        {variant.status === 'new' ? 'Import' : 'Import price'}
                      </Button>
                    )}
                    {variant.status === 'conflict' && variant.conflict !== 'duplicate_code' && (
                      <Button
                        variant="link"
                        disabled={importing != null}
                        onClick={() => {
                          setToLink(variant)
                          confirmLink()
                        }}
                      >
                        Link existing SKU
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
