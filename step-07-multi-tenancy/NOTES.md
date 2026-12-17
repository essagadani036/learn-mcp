Live URL: run `npm run deploy`, then put the printed `/mcp` URL here.

# Step 07 notes: Multi-tenant MCP servers and databases

Step 6 made the server safe for one company's data. This step makes multi-tenancy the architecture: one tenant context per request, a router that sends each company to the right database, per-company settings, member management, and helpers every later step reuses.

The full isolation comparison and decision are in [TENANCY.md](TENANCY.md).

## One tenant context per request

`resolveTenant()` in `src/tenant.ts` runs once per `/mcp` request and returns:

```ts
{ userId, orgId, role, tier }
```

- `userId` and `orgId` come only from the verified token (`sub`, plus the signed company claim). No tool takes a company or user ID as input.
- `role` is re-read from the `member` table on every request, so a removed member or a demoted admin loses access on the next call.
- `tier` comes from the `tenants` registry in D1 (`shared` or `dedicated`).

`createServer(tenant, deps)` hands that context to every tool.

## The tenant router

`forTenant(tenant, fn)` in `src/db.ts` is the only place that chooses a database:

- `shared` → the `HYPERDRIVE` binding (shared Neon database)
- `dedicated` → the `HYPERDRIVE_ENTERPRISE` binding (the company's own Neon database)

Both databases have the same numbered migrations, and `npm run db:migrate:all` applies them to every tenant database in one run. Tool code never knows which tier it is on.

## Environments and databases

The bootcamp expects one Neon branch per step. This environment cannot create branches, so each step and tier got its own **database** on the same branch instead:

| Database | Used by |
| --- | --- |
| `learn_mcp_step_07` | shared-tier companies (Hyperdrive `learn-mcp-step-07-db`) |
| `learn_mcp_enterprise` | dedicated-tier companies (Hyperdrive `learn-mcp-enterprise-db`) |

A real deployment would use a branch (or project) per environment; the code does not change.

## Company settings and the KV cache

`get_company_settings` caches each company's settings in Workers KV under `org:<orgId>:settings` (one hour), and `update_company_settings` (admin only) clears that key after writing. A cache key without the company would hand one company's settings to another, which is why `tenantKey()` exists.

## Members and invitations

- `list_my_companies` lists the caller's companies. No tool switches companies: the user reconnects and picks another one.
- `invite_member` and `remove_member` are admin-only and check the role themselves. They write through Better Auth's adapter, because the organization plugin's HTTP endpoints expect a browser session, not the connector's OAuth token.
- The server sends no email. `invite_member` returns an accept link, and `/accept-invitation?id=...` works only for a signed-in user whose email matches the invitation.

## Helpers for later steps

- `tenantKey(tenant, ...parts)` for KV keys and log fields.
- `tenantObjectName(tenant, ...parts)` for Durable Object names.
- `TenantEnvelope` (`{ orgId, userId, requestId }`) plus `tenantEnvelope()` and `parseTenantEnvelope()` for queue messages, Workflow runs, tasks and events.

## Tests

`npm test` runs the step 6 suites on this step's code, the query check, and `test/tenancy/`:

- scoped keys and object names differ per company, and the envelope rejects malformed input;
- no tool input schema has `org_id`, `orgId`, `user_id` or `userId`;
- the tier comes from the registry; a token naming another company is ignored; access ends after removal;
- a dedicated-tier company's rows come from its own database, and the shared database returns nothing for it.

## Run, test, deploy

```bash
npm install
npm run db:migrate:all            # shared and enterprise databases
npm run db:set-connector-password # if the connector role is new here
npm run dev
npm test
npm run typecheck
```

Deploy: set `BETTER_AUTH_URL` to the Worker URL, `npx wrangler secret put BETTER_AUTH_SECRET`, then `npm run deploy`. The two Hyperdrive bindings carry the database credentials.

## Notes

- D1 holds sign-in data and the tenant registry; Neon holds business data.
- The connector role (`app_connector`) is cluster-wide, so the step 6 and 7 databases share it.
- Register a company as `dedicated` in the `tenants` table to route it to the enterprise database.

## Reflection

Add these three lines before submitting, in your own words:

- What I learned:
- What was hard, and how I got past it:
- What I will learn next on my own:
