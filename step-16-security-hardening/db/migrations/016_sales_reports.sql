-- 016: Year-end sales reports built by a Workflow
--
-- start_sales_report inserts a row here and starts a generate_sales_report
-- Workflow instance whose ID is the report_id. The Workflow moves the row
-- through its steps (queued -> running -> awaiting_approval -> published, or
-- refused), saving the finished totals once they are computed.
--
-- Each report belongs to one company and the user who started it. Like every
-- business table it carries org_id and uses the same forced row-level
-- security, so the status and approval tools can only read the caller's
-- company's rows.

create table reports (
  org_id text not null,
  report_id text not null,
  created_by text not null,
  year integer not null check (year >= 2000 and year <= 2100),
  status text not null default 'queued'
    check (
      status in (
        'queued',
        'running',
        'awaiting_approval',
        'published',
        'refused',
        'failed'
      )
    ),
  current_step text not null default 'queued',
  summary jsonb,
  approved_by text,
  error_reason text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  published_at timestamptz,
  primary key (org_id, report_id)
);

create index reports_created_by_idx
  on reports (org_id, created_by, created_at desc);

alter table reports enable row level security;
alter table reports force row level security;
create policy tenant_isolation on reports
  for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

-- New tables normally get these grants from migration 006's default
-- privileges; granting them explicitly keeps this migration self-explanatory.
grant select, insert, update, delete on reports to app_connector;
