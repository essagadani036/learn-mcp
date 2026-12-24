-- 0002: The tenant registry
--
-- Which isolation tier each company gets, and the name of the database that
-- holds its business data. It lives in D1 (the control plane) because the
-- server must know the tier before it can choose a database connection.
--
--   shared     the shared Neon database, with row-level security
--   dedicated  the company's own Neon database (enterprise tier)

create table if not exists tenants (
  org_id text primary key,
  tier text not null default 'shared' check (tier in ('shared', 'dedicated')),
  database_name text not null
);
