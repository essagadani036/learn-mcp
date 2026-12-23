-- 007: Row-level security
--
-- Each policy compares a row's org_id with the company set for the current
-- transaction: current_setting('app.tenant_id', true). When nothing is set the
-- second argument makes it return NULL instead of raising, and `org_id = NULL`
-- matches nothing: the query fails closed.
--
-- ENABLE turns policies on, and FORCE makes them apply to the table's owner
-- too. Without FORCE, the owner role that runs migrations and seed scripts
-- would skip every policy.
--
-- One policy for all roles (not just app_connector), so there is no role that
-- quietly reads everything: USING filters which rows a read, update or delete
-- may see, and WITH CHECK refuses writing a row for another company.

alter table customers enable row level security;
alter table customers force row level security;
create policy tenant_isolation on customers
  for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

alter table categories enable row level security;
alter table categories force row level security;
create policy tenant_isolation on categories
  for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

alter table products enable row level security;
alter table products force row level security;
create policy tenant_isolation on products
  for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

alter table orders enable row level security;
alter table orders force row level security;
create policy tenant_isolation on orders
  for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

alter table order_items enable row level security;
alter table order_items force row level security;
create policy tenant_isolation on order_items
  for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

-- The staging spreadsheet is company data too.
alter table staging.flat_sales enable row level security;
alter table staging.flat_sales force row level security;
create policy tenant_isolation on staging.flat_sales
  for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

-- The demo helper tables from step 5 have no company and are no longer needed
-- once the data is normalized.
drop table if exists staging.demo_customers;
drop table if exists staging.demo_products;
