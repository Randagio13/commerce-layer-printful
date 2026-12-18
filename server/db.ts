import pg from 'pg'

export interface Db {
  query(text: string, values?: unknown[]): Promise<{ rows: any[] }>
}

/**
 * One row per Commerce Layer shipment to send to Printful. It is also the job queue: a pending row is
 * attempted when `next_attempt_at` has passed. It holds no customer data.
 * `held`: Printful stopped the order after it was sent, and we put the shipment on hold.
 * `closed` is final: shipped, canceled, or a refused cancellation the merchant dismissed.
 *
 * The status check is rewritten at every start, so a table created by an older version accepts new statuses.
 * Row level security without policies hides the table from the Supabase Data API; its owner still has access.
 */
// shortcut: rewrites the status check at every start, add numbered migrations when columns change
export const schema = `
  create table if not exists submissions (
    organization text not null,
    test boolean not null,
    shipment_id text not null,
    shipment_number text not null,
    status text not null default 'pending',
    printful_order_id bigint,
    attempts integer not null default 0,
    next_attempt_at timestamptz not null default now(),
    error text,
    updated_at timestamptz not null default now(),
    primary key (organization, test, shipment_id)
  );
  alter table submissions drop constraint if exists submissions_status_check;
  alter table submissions add constraint submissions_status_check
    check (status in ('pending', 'submitted', 'failed', 'held', 'cancel_refused', 'closed'));
  alter table submissions enable row level security`

export async function connect(connectionString: string): Promise<Db> {
  const pool = new pg.Pool({ connectionString })
  // Without a listener, a dropped idle connection would stop the process
  pool.on('error', (error) => console.error('Database connection lost:', error.message))
  await pool.query(schema)
  return pool
}
