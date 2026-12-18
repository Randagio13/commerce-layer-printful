# Commerce Layer–Printful integration

Imports Printful products into Commerce Layer as SKUs with prices, and sends paid shipments to Printful. It copies tracking back, cancels refunded orders in Printful and lists the orders Printful stops. It keeps no database: the Printful state of each shipment is stored in its Commerce Layer metadata. See [the decisions](docs/adr/0001-self-hosted-integration.md) and [the glossary](GLOSSARY.md).

## Run locally

Requires Node 24 or later and pnpm.

1. `pnpm install`
2. Copy `.env.example` to `.env` and fill it in, with Commerce Layer **test** credentials.
3. `pnpm server` starts the API.
4. `pnpm app`, in a second terminal, starts the app. In the problems screen, **Check now** sends paid Printful shipments and copies Printful updates. With test credentials it only creates Printful drafts. **With live credentials it confirms the orders, and Printful charges you.**
5. `pnpm app:link` prints the address to open. It contains a short-lived access token, so do not share it.

`pnpm test` and `pnpm typecheck` check the code.
