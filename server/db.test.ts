import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { PGlite } from '@electric-sql/pglite'
import { schema } from './db.ts'

const db = new PGlite()
after(() => db.close())

test('a table from an older version accepts the new statuses and keeps its rows', async () => {
  await db.exec(`
    create table submissions (
      organization text not null,
      test boolean not null,
      shipment_id text not null,
      shipment_number text not null,
      status text not null default 'pending' check (status in ('pending', 'submitted', 'failed')),
      printful_order_id bigint,
      attempts integer not null default 0,
      next_attempt_at timestamptz not null default now(),
      error text,
      updated_at timestamptz not null default now(),
      primary key (organization, test, shipment_id)
    );
    insert into submissions (organization, test, shipment_id, shipment_number, status) values ('org', true, 's1', 'N-1', 'submitted')`)

  await db.exec(schema)
  await db.exec(schema)
  await db.query(`insert into submissions (organization, test, shipment_id, shipment_number, status) values ('org', true, 's2', 'N-2', 'closed')`)

  const { rows } = await db.query('select shipment_id, status from submissions order by shipment_id')
  assert.deepEqual(rows, [{ shipment_id: 's1', status: 'submitted' }, { shipment_id: 's2', status: 'closed' }])
  await assert.rejects(db.query(`update submissions set status = 'unknown'`), /submissions_status_check/)
})
