-- 018: Business events and the transactional outbox
--
-- A business change and the event announcing it are written in ONE
-- transaction: either the order and its order.created row both commit, or
-- neither does. A rolled-back order can therefore never send an event, and a
-- committed order can never lose one because a client was slow.
--
-- After the commit, the tool hands the event IDs to Cloudflare Queues (see
-- src/events.ts). The consumer delivers them to each subscriber's Durable
-- Object and marks them published. Delivery is at least once; every event has
-- a stable event_id, so a subscriber that sees one twice ignores the copy.
--
-- The outbox carries company payloads, so it is business data: it has org_id
-- and the same forced row-level security as every other tenant table.

create table events_outbox (
  -- The order events are read in, and the cursor a client resumes from.
  event_seq bigint generated always as identity primary key,
  org_id text not null,
  -- Generated once by the database and never changed: the ID a client
  -- deduplicates on, even when the same event is delivered again.
  event_id uuid not null default gen_random_uuid(),
  event_name text not null
    check (event_name in ('order.created', 'sales.threshold_reached')),
  -- The small, shaped payload (IDs and totals, never full records or
  -- personal data). Validated in the code against its event's schema.
  payload jsonb not null,
  -- Who caused the event, for the audit trail.
  actor_id text not null,
  created_at timestamptz not null default now(),
  -- Set by the queue consumer once every subscriber's object has the event.
  published_at timestamptz,
  unique (org_id, event_id)
);

-- The publisher sweeps unsent events; the partial index keeps that cheap.
create index events_outbox_pending_idx
  on events_outbox (org_id, event_seq)
  where published_at is null;

-- One sales.threshold_reached per company per month, however many orders
-- cross the threshold: the second insert conflicts and does nothing.
create unique index events_outbox_threshold_uidx
  on events_outbox (org_id, event_name, (payload ->> 'month'))
  where event_name = 'sales.threshold_reached';

alter table events_outbox enable row level security;
alter table events_outbox force row level security;
create policy tenant_isolation on events_outbox
  for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

-- The identity column's sequence needs its own grant; new tables normally get
-- these from migration 006's default privileges, and granting them explicitly
-- keeps this migration self-explanatory.
grant select, insert, update, delete on events_outbox to app_connector;
grant usage, select on sequence events_outbox_event_seq_seq to app_connector;
