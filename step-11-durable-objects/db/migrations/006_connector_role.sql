-- 006: A least-privilege role for the server
--
-- Two roles touch this database:
--   * the owner role (neondb_owner) runs migrations and seed scripts;
--   * app_connector is what the Worker connects as, through Hyperdrive.
--
-- app_connector can read and write business rows, but cannot change the schema
-- and cannot skip row-level security. NOBYPASSRLS is the important one: a role
-- created in the Neon console or API joins neon_superuser and gets BYPASSRLS,
-- which would make every policy in migration 007 decorative.
--
-- The role's password is not in this file. `scripts/set-connector-password.ts`
-- sets it from .dev.vars.

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'app_connector') then
    execute 'create role app_connector login nosuperuser nocreatedb nocreaterole noinherit noreplication nobypassrls';
  end if;
end
$$;

grant usage on schema public to app_connector;
grant usage on schema staging to app_connector;

grant select, insert, update, delete on all tables in schema public to app_connector;
grant select on all tables in schema staging to app_connector;
grant usage, select on all sequences in schema public to app_connector;

-- Tables added later get the same grants.
alter default privileges for role neondb_owner in schema public
  grant select, insert, update, delete on tables to app_connector;
alter default privileges for role neondb_owner in schema public
  grant usage, select on sequences to app_connector;

-- The server never creates objects.
revoke create on schema public from app_connector;
revoke create on schema public from public;

-- TRUNCATE is not covered by row-level security, so neither role may have it.
-- The owner can re-grant it, but not by accident.
revoke truncate on all tables in schema public from app_connector, neondb_owner, public;
revoke truncate on all tables in schema staging from app_connector, neondb_owner, public;

-- Functions are executable by PUBLIC unless revoked. Since a SECURITY DEFINER
-- function runs with its owner's rights, the connector must not reach one.
revoke execute on all functions in schema public from public, app_connector;
grant execute on all functions in schema public to neondb_owner;
