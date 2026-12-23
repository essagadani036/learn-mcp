-- 014: Idempotent draft submission
--
-- submit_draft saves a draft (held in a Durable Object) as an order in Neon,
-- then clears the draft. If the Worker crashes or the network fails after the
-- order is written but before the draft is cleared, the user retries.
--
-- draft_id records which draft produced an order. The unique index makes a
-- second insert for the same draft conflict instead of creating a duplicate,
-- so a retry reads back the order that already exists. Non-draft orders have
-- draft_id NULL; PostgreSQL treats NULLs as distinct, so they never conflict.

alter table orders add column if not exists draft_id text;

create unique index if not exists orders_org_draft_uidx
  on orders (org_id, draft_id);
