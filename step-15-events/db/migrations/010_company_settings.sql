-- 010: Per-company settings
--
-- Settings differ per company, so they live in the company's own database
-- (shared or dedicated) and follow the same row-level security as every other
-- business table. The server caches them in Workers KV under a company-scoped
-- key, and clears that entry when an admin changes them.

create table company_settings (
  org_id text primary key,
  currency text not null default 'PKR' check (currency ~ '^[A-Z]{3}$'),
  fiscal_year_start_month integer not null default 1
    check (fiscal_year_start_month between 1 and 12),
  sales_threshold numeric(12, 2) not null default 0
    check (sales_threshold >= 0),
  updated_at timestamptz not null default now()
);

insert into company_settings (org_id)
values ('demo-company')
on conflict (org_id) do nothing;

alter table company_settings enable row level security;
alter table company_settings force row level security;

create policy tenant_isolation on company_settings
  for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

-- The connector may read and write settings, but only through the policy.
grant select, insert, update, delete on company_settings to app_connector;
