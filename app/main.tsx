import { type ClAppProps, createApp, ErrorBoundary, I18NProvider, TokenProvider } from '@commercelayer/app-elements'
import { useState } from 'react'
import { Route, Switch } from 'wouter'
import { ProblemsPage } from './ProblemsPage.tsx'
import { ProductList } from './ProductList.tsx'
import { ProductPage } from './ProductPage.tsx'
import '@commercelayer/app-elements/vendor.css'
import '@commercelayer/app-elements/style.css'

const PRICE_LIST_KEY = 'printful:priceListId'

function App() {
  // Remembered across visits: a merchant usually imports into the same price list
  const [priceListId, setPriceListId] = useState(() => localStorage.getItem(PRICE_LIST_KEY) ?? '')
  const choosePriceList = (id: string) => {
    localStorage.setItem(PRICE_LIST_KEY, id)
    setPriceListId(id)
  }
  return (
    <Switch>
      <Route path="/products/:id">
        {({ id }) => <ProductPage key={id} id={id} savedPriceListId={priceListId} onPriceListChange={choosePriceList} />}
      </Route>
      <Route path="/problems">
        <ProblemsPage />
      </Route>
      <Route>
        <ProductList />
      </Route>
    </Switch>
  )
}

createApp(
  (props: ClAppProps) => (
    <ErrorBoundary hasContainer>
      {/* kind must match the type chosen for the custom app in the Dashboard: "SKUs" cannot create prices, "Generic" can */}
      <TokenProvider kind="generic" appSlug="printful" devMode={import.meta.env.DEV} {...props}>
        <I18NProvider>
          <App />
        </I18NProvider>
      </TokenProvider>
    </ErrorBoundary>
  ),
  'printful',
)
