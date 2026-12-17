import { Alert, Avatar, EmptyState, HomePageLayout, ListItem, Section, Spacer, Spinner, Text } from '@commercelayer/app-elements'
import { useLocation } from 'wouter'
import { useGet } from './api.ts'

interface Product {
  id: number
  name: string
  variants: number
  thumbnailUrl: string | null
}

export function ProductList() {
  const { data: products, error } = useGet<Product[]>('products')
  const [, setLocation] = useLocation()

  return (
    <HomePageLayout title="Printful catalog">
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
