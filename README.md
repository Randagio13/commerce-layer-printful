# Commerce Layer–Printful integration

Imports Printful products into Commerce Layer as SKUs with prices. Order fulfillment comes next, see [the decisions](docs/adr/0001-hosted-multi-merchant-integration.md) and [the glossary](GLOSSARY.md).

## Run locally

Requires Node 24 or later and pnpm.

1. `pnpm install`
2. Copy `.env.example` to `.env` and fill it in, with Commerce Layer **test** credentials.
3. `pnpm server` starts the API.
4. `pnpm app`, in a second terminal, starts the app.
5. `pnpm app:link` prints the address to open. It contains a short-lived access token, so do not share it.

`pnpm test` and `pnpm typecheck` check the code.
