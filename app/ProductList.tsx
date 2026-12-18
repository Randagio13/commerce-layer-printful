import { Alert, Avatar, Button, EmptyState, HomePageLayout, ListItem, Section, Spacer, Spinner, Text } from '@commercelayer/app-elements'
import { useLocation } from 'wouter'
import type { Problem } from '../server/orders.ts'
import { useGet } from './api.ts'

interface Product {
  id: number
  name: string
  variants: number
  thumbnailUrl: string | null
}

export function ProductList() {
  const { data: products, error } = useGet<Product[]>('products')
  const { data: problems } = useGet<Problem[]>('problems')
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
      <Spacer top="14">
        {error ? (
          <Alert status="error">{error.message}</Alert>
        ) : !products ? (
          <Spinner />
        ) : products.length === 0 ? (
          <EmptyState title="No products yet" description="Add a product to your Printful store, then come back here." />
        ) : (
          <Section title="Products">
            {products.map(({ id, name, variants, thumbnailUrl }) => (
              <ListItem
                key={id}
                icon={<Avatar src={thumbnailUrl} alt="" size="small" />}
                onClick={() => setLocation(`/products/${id}`)}
              >
                <div>
                  <Text tag="div" weight="semibold">
                    {name}
                  </Text>
                  <Text tag="div" size="small" variant="info">
                    {variants === 1 ? '1 variant' : `${variants} variants`}
                  </Text>
                </div>
              </ListItem>
            ))}
          </Section>
        )}
      </Spacer>
    </HomePageLayout>
  )
}
