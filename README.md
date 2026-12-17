# Commerce Layer–Printful integration

Imports Printful products into Commerce Layer as SKUs with prices, and sends paid shipments to Printful. Tracking and cancellations come next, see [the decisions](docs/adr/0001-hosted-multi-merchant-integration.md) and [the glossary](GLOSSARY.md).

## Run locally

Requires Node 24 or later and pnpm.

1. `pnpm install`
2. Copy `.env.example` to `.env` and fill it in, with Commerce Layer **test** credentials.
3. `pnpm db` starts Postgres in Docker.
4. `pnpm server` starts the API. It also looks for paid Printful shipments, now and every 15 minutes. With test credentials it only creates Printful drafts. **With live credentials it confirms the orders, and Printful charges you.**
5. `pnpm app`, in a second terminal, starts the app.
6. `pnpm app:link` prints the address to open. It contains a short-lived access token, so do not share it.

`pnpm test` and `pnpm typecheck` check the code.
