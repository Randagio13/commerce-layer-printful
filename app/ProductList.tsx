import {
  Alert,
  Avatar,
  Button,
  EmptyState,
  HomePageLayout,
  ListItem,
  Section,
  SkeletonTemplate,
  Spacer,
  Text,
} from '@commercelayer/app-elements'
import { useLocation } from 'wouter'
import type { Problem } from '../server/orders.ts'
import { useGet } from './api.ts'

interface Product {
  id: number
  name: string
  variants: number
  imported: number
  thumbnailUrl: string | null
}

/** Shaped like real rows, so the list does not jump when it arrives. */
const placeholders: Product[] = [1, 2, 3].map((id) => ({
  id: -id,
  name: 'Loading product',
  variants: 1,
  imported: 0,
  thumbnailUrl: null,
}))

export function ProductList() {
  const { data: products, error, mutate, isValidating } = useGet<Product[]>('products')
  const { data: problems, error: problemsError } = useGet<Problem[]>('problems')
  const { data: unsplitMarkets } = useGet<string[]>('unsplit-markets')
  const [, setLocation] = useLocation()

  return (
    <HomePageLayout
      title="Printful catalog"
      toolbar={{
        buttons: [
          {
            // Always reachable: Check now lives there, even when nothing needs attention
            label: problems?.length ? `Problems (${problems.length})` : 'Problems',
            variant: 'secondary',
            size: 'small',
            onClick: () => setLocation('/problems'),
          },
        ],
      }}
    >
      {problems && problems.length > 0 && (
        <Spacer top="14">
          <Alert status="warning">
            {problems.length === 1 ? '1 shipment needs attention.' : `${problems.length} shipments need attention.`}{' '}
            <Button variant="link" onClick={() => setLocation('/problems')}>
              See problems
            </Button>
          </Alert>
        </Spacer>
      )}
      {unsplitMarkets && unsplitMarkets.length > 0 && (
        <Spacer top="14">
          <Alert status="warning">
            {unsplitMarkets.length === 1 ? `Market ${unsplitMarkets[0]} does` : `Markets ${unsplitMarkets.join(', ')} do`} not
            split shipments. An order mixing Printful and other products would reach Printful as one shipment, and
            Printful would refuse it. In Commerce Layer, set the inventory model of{' '}
            {unsplitMarkets.length === 1 ? 'this market' : 'these markets'} to the "Split shipments" strategy.
          </Alert>
        </Spacer>
      )}
      {problemsError && (
        <Spacer top="14">
          <Alert status="warning">Shipment problems could not be loaded: {problemsError.message}</Alert>
        </Spacer>
      )}
      <Spacer top="14">
        {error ? (
          <EmptyState
            title="The catalog could not be loaded"
            description={error.message}
            action={
              <Button disabled={isValidating} onClick={() => mutate()}>
                Try again
              </Button>
            }
          />
        ) : products?.length === 0 ? (
          <EmptyState title="No products yet" description="Add a product to your Printful store, then come back here." />
        ) : (
          <SkeletonTemplate isLoading={!products}>
            <Section title="Products">
              {(products ?? placeholders).map(({ id, name, variants, imported, thumbnailUrl }) => (
                <ListItem
                  key={id}
                  icon={<Avatar src={thumbnailUrl} alt="" size="small" />}
                  onClick={products && (() => setLocation(`/products/${id}`))}
                >
                  <div>
                    <Text tag="div" weight="semibold">
                      {name}
                    </Text>
                    <Text tag="div" size="small" variant="info">
                      {imported} of {variants} {variants === 1 ? 'variant' : 'variants'} imported
                    </Text>
                  </div>
                </ListItem>
              ))}
            </Section>
          </SkeletonTemplate>
        )}
      </Spacer>
    </HomePageLayout>
  )
}
