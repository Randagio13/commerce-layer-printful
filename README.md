# Commerce Layer–Printful integration

Imports Printful products into Commerce Layer as SKUs with prices, and sends paid shipments to Printful. It copies tracking back, cancels refunded orders in Printful and lists the orders Printful stops. See [the decisions](docs/adr/0001-hosted-multi-merchant-integration.md) and [the glossary](GLOSSARY.md).

## Run locally

Requires Node 24 or later and pnpm.

1. `pnpm install`
2. Copy `.env.example` to `.env` and fill it in, with Commerce Layer **test** credentials.
3. `pnpm db` starts Postgres in Docker.
4. `pnpm server` starts the API. It also looks for paid Printful shipments, now and every 15 minutes. With test credentials it only creates Printful drafts. **With live credentials it confirms the orders, and Printful charges you.**
5. `pnpm app`, in a second terminal, starts the app.
6. `pnpm app:link` prints the address to open. It contains a short-lived access token, so do not share it.

`pnpm test` and `pnpm typecheck` check the code.

## Deploy to Supabase

The API runs as the Supabase Edge Function `api`, with the project's Postgres. Supabase Cron calls it every 15 minutes to look for paid shipments. The free plan is enough with test credentials. Move to Pro before using live credentials, because free projects pause after a week of low activity and then stop sending orders.

1. Create a Supabase project, then `supabase login` and `supabase link --project-ref <project-ref>`.
2. Create `supabase/functions/.env`, which git ignores, with the same Commerce Layer and Printful settings as `.env`, without `DATABASE_URL`. The function uses the project database. Add `CRON_SECRET`, a long random value such as the output of `openssl rand -hex 32`.
3. `supabase secrets set --env-file supabase/functions/.env`
4. `supabase functions deploy api`
5. In the SQL editor, store the function address and the cron secret in Vault:
   ```sql
   select vault.create_secret('https://<project-ref>.supabase.co/functions/v1/api/run', 'printful_run_url');
   select vault.create_secret('<CRON_SECRET>', 'printful_cron_secret');
   ```
6. `supabase db push` schedules the check.

To see that it works, `select status_code, created from net._http_response order by created desc limit 5` should show `202` every 15 minutes, and the function logs show any error. The `submissions` table has row level security without policies, so the Data API cannot read it.
