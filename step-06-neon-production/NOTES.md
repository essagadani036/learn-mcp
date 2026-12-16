Live URL: run `npm run deploy`, then put the printed `/mcp` URL here.

# Step 06 notes: Production data tools on Neon

Step 5's sales server, made ready for paying customers: Hyperdrive pools the connections, the Worker connects as a least-privilege role, the database enforces row-level security, the list tool pages, and the write tool is transactional.

## Environments

The bootcamp expects one Neon branch per step. This environment has no access to the Neon account, so step 6 uses its own **database** (`learn_mcp_step_06`) on the same Neon branch as step 5, created with `scripts/create-database.ts`. That keeps the two steps' tables apart, which is the property that matters while they are graded. A real deployment should use a separate branch per environment (the README's step 2), and `DATABASE_URL` would then point at it.

## Hyperdrive and pooling

Before this step, every Worker request opened a direct Postgres connection. Under load that exhausts the database's connection limit. Hyperdrive keeps a pool of connections to the origin and hands the Worker a connection quickly:

- `wrangler hyperdrive create learn-mcp-step-06-db --caching-disabled` created the config.
- `wrangler.jsonc` binds it as `HYPERDRIVE`; `src/db.ts` uses `env.HYPERDRIVE.connectionString`.
- Locally, the Worker uses `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` from `.dev.vars` (the vitest config loads it from there). It is never in the committed wrangler config.

**Query caching is off on purpose.** Hyperdrive's cache keys on the query text, not on the company set for the transaction. `select * from orders limit 20` is the same text for every company, so a cached answer could hand company A's rows to company B. Row-level security runs in Postgres and cannot see into Hyperdrive's cache, so the cache has to be off for this database (book lesson 19.9).

## Two roles

| Role | Used by | Can |
| --- | --- | --- |
| `neondb_owner` | migrations, seed scripts | everything, including DDL |
| `app_connector` | the Worker (through Hyperdrive) | select, insert, update, delete on business tables; **no** DDL, **no** `BYPASSRLS` |

The connector role is created by migration 006 (`NOBYPASSRLS` explicitly), because a role made in the Neon console joins `neon_superuser` and would skip every policy. Its password is set by `npm run db:set-connector-password` from `.dev.vars`, so it is never in a migration. The test reads `rolbypassrls` from `pg_roles` and fails if it is ever true.

## Row-level security

Migration 007 enables and **forces** RLS on every business table (including `staging.flat_sales`) and adds one policy for all roles:

```sql
using (org_id = current_setting('app.tenant_id', true))
with check (org_id = current_setting('app.tenant_id', true))
```

- `FORCE` matters because the owner runs migrations and seeds; without it, the owner would skip the policy.
- `current_setting('app.tenant_id', true)` returns NULL when nothing is set, and `org_id = NULL` matches nothing: it fails closed.
- `USING` filters reads, updates and deletes; `WITH CHECK` refuses writes for another company.

`forTenant(tenant, fn)` in `src/db.ts` opens a transaction and runs `select set_config('app.tenant_id', $1, true)` with the company from the verified token. The third argument makes it transaction-local, so a pooled connection never carries it into the next request (book lesson 19.9).

## Tools

- `list_orders`: date range, customer and product filters, cursor pagination (20 by default, 50 max), one row per order with its total. The cursor is an opaque base64 of the last row's date and ID.
- `get_sales_summary`: totals by month, product or customer, for a date range.
- `create_order`: strict Zod validation, checks the customer and every product first, then inserts the order and its lines in one transaction, copying each product's current price into `unit_price`. A validation failure throws inside the transaction, so nothing is committed, and the tool returns a recoverable message.
- `describe_schema`, `answer_business_question` and `compare_designs` from step 5 still work, now through `forTenant`.
- `list_company_members` stays from step 4 (D1, not Postgres).

Every business query keeps its explicit `org_id = $1` even though RLS also enforces it: defence in depth.

## What RLS does not cover (book lesson 19.10)

| Gap | Here |
| --- | --- |
| The company in every key | Composite keys and FKs include `org_id`. |
| "Not found" vs "not yours" | Tools look rows up only inside the tenant, so another company's row is indistinguishable from a missing one. |
| `SECURITY DEFINER` functions | None exist, and `EXECUTE` is revoked from the connector (a test counts them). |
| Views that skip RLS | No views or materialized views exist (a test counts them). |
| `TRUNCATE` | Not covered by RLS, so it is revoked from both roles. |
| Query caching | Hyperdrive caching is disabled. |
- Logs: the tools log no rows or note contents, only errors.

## The data matrix and planted bugs

`test/server.test.ts` seeds a second company (`matrix-company-b`) and, acting as the demo company through the connector role, reads every table and asserts no row belongs to the other company. It also tries to insert another company's row (must fail) and checks RLS is enabled and forced with both `USING` and `WITH CHECK`.

Planting bugs (run during this step) shows what each check can catch:

| Planted bug | Data matrix | Query check |
| --- | --- | --- |
| A policy with `WITH CHECK (true)` on `customers` | **caught it**: the write probe's promise resolved instead of rejecting | no |
| A tool query run outside `forTenant` (`list_orders` used `withDatabase`) | **caught it**: with no company set, RLS returned nothing, and `list_orders` returned 0 rows instead of 5 | no |
| A tool query with no `org_id` in its WHERE (`list_orders`) | **could not catch it**: the matrix still passed, because RLS hides the other company's rows | **caught it**: `list_orders` failed the `org_id = $1` check |

The third one is the lesson: RLS makes a missing filter harmless for isolation, but the query check is what keeps the SQL honest. The second one shows that a missing `forTenant` fails closed (empty, not leaked), so the matrix's value is catching a broken tool as well as a leak.

## Run, test, deploy

```bash
npm install
npm run db:migrate                    # against DATABASE_URL (owner)
npm run db:set-connector-password     # sets app_connector's password
npm run dev
npm test
npm run typecheck
```

Tests need `DATABASE_URL` and the Hyperdrive local connection string in `.dev.vars`.

Deploy:

```bash
npx wrangler secret put BETTER_AUTH_SECRET
# BETTER_AUTH_URL in wrangler.jsonc must be the Worker's URL
npm run deploy
```

The Hyperdrive binding carries the database credentials, so the Worker needs no `DATABASE_URL` secret.

## Notes

- D1 holds sign-in data only; Neon holds business data.
- The order ID comes from `max(ORD-nnnnn) + 1` inside the transaction; two simultaneous orders could collide and one would fail cleanly with a unique-key error.
- `pg` runs in the Workers runtime through `nodejs_compat`, and is pre-bundled for the Vitest runtime in `vitest.config.ts`.

## Reflection

Add these three lines before submitting, in your own words:

- What I learned:
- What was hard, and how I got past it:
- What I will learn next on my own:
