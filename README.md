# Commerce Layer–Printful integration

A self-hosted integration between Commerce Layer and Printful: one deployment per merchant, with no database and no scheduled jobs. The Printful state of each shipment is stored in its Commerce Layer metadata. See [the decisions](docs/adr/0001-self-hosted-integration.md) and [the glossary](GLOSSARY.md).

## What it does

- **Catalog:** imports Printful store products into Commerce Layer as SKUs with images, in the Printful shipping category, with the Printful retail price in a price list you choose. Import a whole product or a single variant; an existing SKU is linked only when you say so.
- **Prices:** a retail price changed in the Printful Dashboard updates the Commerce Layer price the app created. Prices set by hand are never overwritten; the product page shows the ones that differ from Printful.
- **Cost and margin:** for each variant, what Printful charges to make and send one item to a country you pick, and the margin left on the retail price.
- **Orders:** a paid Commerce Layer shipment of Printful SKUs is sent to Printful at once: confirmed in live mode, a draft in test mode. Tracking, holds, failures and cancellations come back to the shipment, and a refunded order is cancelled in Printful.
- **Problems:** lists the shipments Printful stopped or refused, with Retry, Dismiss and **Check now** for anything a webhook missed.
- **Setup checks:** warns about markets whose inventory model does not split shipments, and names the permissions a user is missing.

## Before you start

- **Commerce Layer:** integration API credentials with the **Admin** role, one pair for test and one for live. The app creates SKUs, prices, packages, parcels and webhooks, and updates shipments.
- **Printful:** a private token with the `orders`, `sync_products/read` and `webhooks` scopes. An account-level token also needs `PRINTFUL_STORE_ID`, the store to use.

## Run locally

Requires Node 24 or later and pnpm.

1. `pnpm install`
2. Copy `.env.example` to `.env` and fill it in, with Commerce Layer **test** credentials.
3. `pnpm server` starts the API.
4. `pnpm app`, in a second terminal, starts the app. In the problems screen, **Check now** sends paid Printful shipments and copies Printful updates. With test credentials it only creates Printful drafts. **With live credentials it confirms the orders, and Printful charges you.**
5. `pnpm app:link` prints the address to open. It contains a short-lived access token, so do not share it.

`pnpm test` and `pnpm typecheck` check the code.

To release, `pnpm release` on `main` raises the version from the conventional commits since the last tag, commits it as `chore(release): vX.Y.Z`, tags it and pushes. The tag opens a draft GitHub Release with generated notes.

## Deploy

Each merchant deploys their own copy. It serves the app and the API from one address, with the settings of `.env.example` as environment variables. Pick one platform. Deploy test and live as separate copies, each with its own Commerce Layer credentials. **A copy with live credentials confirms orders, and Printful charges you.**

Every market that sells Printful products needs an inventory model with the **Split shipments** strategy, so an order mixing Printful and other products gets a shipment of its own for the Printful lines. The catalog warns about the markets that do not.

The first import creates the **Printful** shipping category and puts the imported SKUs in it. A Printful shipment is sent with Printful's `STANDARD` service. For another one, add `printful_shipping` to the metadata of the Commerce Layer shipping method, with the Printful service ID as value, for example `"printful_shipping": "PRINTFUL_FAST"`.

People who use the app need permission to create and update SKUs and prices. Without it, the app names the permissions that are missing.

Then add the deployed address to your Commerce Layer organization as a custom app of type **Generic**: an SKUs app cannot create prices. The type cannot be changed later, and any other type is refused with "Invalid token" in the browser console.

Last, `pnpm webhooks https://your-deployment-address` creates the Commerce Layer webhooks for paid and cancelled shipments, so they reach Printful at once, and the Printful webhook for tracking, holds, failures, cancellations and product changes, so they reach Commerce Layer at once. After upgrading from a version without price updates, run it again to add product changes. It prints `CL_WEBHOOK_SECRETS=...` and `PRINTFUL_WEBHOOK_SECRET=...`: add them to the settings and redeploy. Running it again creates nothing new and prints the same lines. Printful keeps one webhook address per store: if the store already sends its webhooks elsewhere, the script stops. A shipment whose webhook keeps failing is still caught by **Check now**; a price that did not follow shows as changed on its product page. A retail price changed in the Printful Dashboard reaches Commerce Layer within seconds; Printful sends no webhook for one changed through its API, so update that one from the product page.

### Cloudflare Workers

1. `pnpm dlx wrangler login`
2. `pnpm dlx wrangler secret bulk .env` uploads the settings.
3. `pnpm dlx wrangler deploy` builds the app and deploys it with the API (`wrangler.jsonc`).

The Free plan allows 10 ms of CPU and 50 external calls per request. Imports and Check now work in batches to stay within it. If requests fail with error 1102 (CPU limit), use the Paid plan.

### Vercel

1. Import the repository in Vercel. `vercel.json` sets the build and the routes.
2. Add the settings under Settings → Environment Variables, then redeploy.

Every `/api` path goes to the function `api/handler.ts`.

### Netlify

1. Import the repository in Netlify. `netlify.toml` sets the build and the routes.
2. Add the settings under Site configuration → Environment variables, or run `pnpm --package=netlify-cli dlx netlify env:import .env`, then redeploy.

Every `/api` path goes to the function `netlify/functions/api.ts`.

## Known limits

- Cost estimates leave out countries that need a state and ZIP code: the US, Canada, Australia, Brazil and Japan.
- The Printful shipping service is set per shipping method, in its metadata (`printful_shipping`); `STANDARD` otherwise.
- A retail price changed through the Printful API sends no webhook: update it from the product page.
