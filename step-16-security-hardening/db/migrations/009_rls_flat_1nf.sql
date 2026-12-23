-- 009: Row-level security for the 1NF staging copy
--
-- staging.flat_sales_1nf was created in step 5 (migration 002) and holds the
-- same company data as staging.flat_sales, so it needs the same policy. The
-- data matrix caught that migration 007 missed it.

alter table staging.flat_sales_1nf enable row level security;
alter table staging.flat_sales_1nf force row level security;

create policy tenant_isolation on staging.flat_sales_1nf
  for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));
