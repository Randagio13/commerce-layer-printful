-- Calls the function every 15 minutes. The function address and the cron secret are read from Vault,
-- so they are not in this file: create them once as described in the README.
create extension if not exists pg_cron;
create extension if not exists pg_net;

select cron.schedule(
  'printful-shipment-check',
  '*/15 * * * *',
  $$
  select net.http_post(
    url := (select decrypted_secret from vault.decrypted_secrets where name = 'printful_run_url'),
    headers := jsonb_build_object(
      'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'printful_cron_secret')
    )
  )
  $$
);
