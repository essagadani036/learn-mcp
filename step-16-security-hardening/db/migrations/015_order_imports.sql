-- 015: Background order imports
--
-- bulk_import_orders records an import here, then hands batches of rows to
-- Cloudflare Queues. The queue consumer writes orders and records every row's
-- outcome in import_rows, keyed by (org_id, import_id, row_number). A repeated
-- delivery finds the row already recorded and writes nothing.
--
-- orders.import_id and orders.import_row record which CSV row produced an
-- order. The unique index is the last line of defence against a duplicate
-- order if two copies of the same message are processed at once: the second
-- insert conflicts and inserts nothing.
--
-- Both new tables are business data, so they carry org_id and use the same
-- forced row-level security as the other tenant tables.

alter table orders add column if not exists import_id text;
alter table orders add column if not exists import_row integer;

create unique index if not exists orders_org_import_row_uidx
  on orders (org_id, import_id, import_row);

create table imports (
  org_id text not null,
  import_id text not null,
  created_by text not null,
  status text not null default 'queued'
    check (status in ('queued', 'processing', 'completed', 'refused', 'failed')),
  total_rows integer not null check (total_rows > 0),
  rows_done integer not null default 0 check (rows_done >= 0),
  rows_failed integer not null default 0 check (rows_failed >= 0),
  status_reason text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  finished_at timestamptz,
  primary key (org_id, import_id)
);

create index imports_created_by_idx
  on imports (org_id, created_by, created_at desc);

create table import_rows (
  org_id text not null,
  import_id text not null,
  row_number integer not null check (row_number > 0),
  status text not null check (status in ('done', 'failed')),
  order_id text,
  reason text,
  processed_at timestamptz not null default now(),
  primary key (org_id, import_id, row_number),
  foreign key (org_id, import_id)
    references imports (org_id, import_id) on delete cascade
);

create index import_rows_failed_idx
  on import_rows (org_id, import_id)
  where status = 'failed';

alter table imports enable row level security;
alter table imports force row level security;
create policy tenant_isolation on imports
  for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

alter table import_rows enable row level security;
alter table import_rows force row level security;
create policy tenant_isolation on import_rows
  for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

-- New tables normally get these grants from migration 006's default
-- privileges; granting them explicitly keeps this migration self-explanatory.
grant select, insert, update, delete on imports to app_connector;
grant select, insert, update, delete on import_rows to app_connector;
