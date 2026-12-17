# Tenancy decision record

How this server keeps companies apart, and why.

## The three isolation models

| | Shared schema + RLS | Schema per tenant | Database per tenant |
| --- | --- | --- | --- |
| Isolation | Policies in one database; one bug in a policy affects everyone | A schema name per company; still one database, one role | Physical separation; a mistake cannot read another database |
| Cost | One database, one Hyperdrive config | One database, one schema each | One database and Hyperdrive config per company |
| Migrations | Run once | Run once, but for every schema (a loop, easy to miss one) | Run on every database (a fan-out script) |
| Noisy neighbour | Shared compute; needs per-company limits | Shared compute | Own compute; an import cannot slow others |
| Backups and restore | All companies together | All together | Per company |
| Compliance | Weakest: data shares storage | Middle | Strongest: "your data is in your database" |
| Best for | Hundreds of small customers | A middle option | A few large or regulated customers |

## The decision

- **Shared database with row-level security** for most companies (the "pool"). Every business table carries `org_id`, RLS is enabled and forced, and each tool transaction sets `app.tenant_id` with `set_config(..., true)`.
- **A dedicated Neon database** for the enterprise tier (the "silo"). The same migrations run on it, the same tools run on it, and the tenant router picks the Hyperdrive binding from the company's tier.
- No schema-per-tenant: it adds migration complexity without the compute or compliance separation an enterprise customer asks for.

The tier for each company lives in the `tenants` table in D1 (`shared` or `dedicated`, plus the database name). The tenant router is `forTenant()` in `src/db.ts`; no tool knows which tier it is on.

## Where the server touches company data

| Place | How the company is carried |
| --- | --- |
| Tools | `Tenant` context from the verified token; every query has `org_id = $1` and runs inside `forTenant` |
| Resources and prompts | Same tenant context passed to `createServer` |
| Postgres | RLS with `current_setting('app.tenant_id', true)`; the setting is transaction-local |
| KV cache | `tenantKey(tenant, "settings")` → `org:<orgId>:settings` |
| Durable Objects (later steps) | `tenantObjectName(tenant, ...)` → `org:<orgId>:user:<userId>:...` |
| Background work (later steps) | `TenantEnvelope` `{ orgId, userId, requestId }`, re-checked by the consumer |
| Logs | No rows or note text are logged |

## Identity and membership

The company comes only from the verified token. No tool takes `org_id` or `user_id` (a test checks every tool's input schema). On every request the server re-reads the caller's membership and role from D1, so a removed member or demoted admin loses access on the next call. A token that names a company the user no longer belongs to falls back to the user's own membership; it never switches companies. To work in another company the user reconnects and picks it, because a token speaks for one company for its whole life.

## Invitations

An admin's `invite_member` tool writes the invitation through Better Auth's adapter and returns an accept link. The server sends no email, so:

- The accept page (`/accept-invitation?id=...`) requires a signed-in session.
- It adds the member only when the signed-in user's email matches the invitation's email exactly (case-insensitive).
- Anyone else sees a message, and nothing is written.

## Test results

`test/tenancy/tenant.test.ts` (run with `npm test`): 8 tests, all passing.

- Tenant-scoped keys and Durable Object names differ per company; the envelope round-trips and malformed ones are rejected.
- Every tool input schema is free of `org_id`, `orgId`, `user_id` and `userId`.
- The tier is read from the tenants registry (`dedicated` only for registered companies).
- A token naming a company the user does not belong to is ignored.
- After a membership is deleted, the next resolution returns nothing.
- A dedicated-tier company's rows are read from its own database, and the same lookup on the shared database returns nothing.

The full step suite also keeps the step 6 checks: row-level security forced on every table, the data matrix, and the query check.
