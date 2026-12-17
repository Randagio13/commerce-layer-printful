# Commerce Layer–Printful Integration

This context connects a merchant's Commerce Layer catalog and orders to their Printful store for product import and print-on-demand fulfillment.

## Accounts and catalog

**Merchant**:
The Commerce Layer customer who connects a Commerce Layer organization and a Printful store to the integration.
_Avoid_: User, client

**Commerce Layer custom app**:
The open-source Dashboard application that a merchant adds to their Commerce Layer organization to configure and manage the integration.
_Avoid_: Commerce Layer plugin

**Commerce Layer integration credentials**:
The organization-specific client ID and secret the hosted service uses for background access to a merchant's Commerce Layer organization.
_Avoid_: Webapp credentials, Dashboard session token

**Printful Public App**:
The OAuth application a merchant authorizes to connect their Printful store to the integration.
_Avoid_: Private token integration

**Printful store product**:
A product configured in a merchant's Printful store, including its print files and sellable variants.
_Avoid_: Catalog product, blank product

**Printful variant**:
A configured, sellable size/color or other option of a **Printful store product**.
_Avoid_: Product ID

**Commerce Layer SKU**:
A sellable product variant in the merchant's Commerce Layer catalog, imported from a **Printful variant**.
_Avoid_: Product, item

**Fulfillment mapping**:
The association between a **Commerce Layer SKU** and the corresponding **Printful variant** used to fulfill it.
_Avoid_: Product link

**Price list**:
A Commerce Layer collection of SKU prices in one currency, selected by the merchant as the destination for imported Printful retail prices.
_Avoid_: Catalog price

## Orders and fulfillment

**Printful shipping category**:
The dedicated Commerce Layer shipping category that puts Printful lines in their own shipment, separate from a merchant's other fulfillment flows.
_Avoid_: Printful stock location

**Mixed order**:
A Commerce Layer order containing **Commerce Layer SKUs** for Printful and for other fulfillment providers.
_Avoid_: Split order

**Printful fulfillment**:
The production and shipment of mapped order lines by Printful after the order is paid.
_Avoid_: Order sync
