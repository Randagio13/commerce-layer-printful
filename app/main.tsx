import { type ClAppProps, createApp, ErrorBoundary, I18NProvider, TokenProvider } from '@commercelayer/app-elements'
import { useState } from 'react'
import { Route, Switch } from 'wouter'
import { ProblemsPage } from './ProblemsPage.tsx'
import { ProductList } from './ProductList.tsx'
import { ProductPage } from './ProductPage.tsx'
import '@commercelayer/app-elements/vendor.css'
import '@commercelayer/app-elements/style.css'

function App() {
  const [priceListId, setPriceListId] = useState('')
  return (
    <Switch>
      <Route path="/products/:id">
        {({ id }) => <ProductPage key={id} id={id} priceListId={priceListId} onPriceListChange={setPriceListId} />}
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
