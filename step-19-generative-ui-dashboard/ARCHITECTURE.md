# Architecture

This file lists the boundaries of Stockroom's sales assistant: the few rules
that keep the server safe and understandable as it grows. Every change must
stay inside them. `scripts/check-architecture.sh` checks the ones a text search
can prove, `test/architecture.test.ts` checks the ones that need a running
server, and CI runs both.

**Why rules and not just review.** From this step on, coding agents write most
of the changes, and nobody reads every line. A written rule plus a check that
blocks is what keeps the shape of the server under control (book lesson 15.10).
An agent may propose changing a rule, but a rule and the code it governs are
never changed in the same commit: the rule change gets its own review first.

## The boundaries

### 1. One database door

- `src/db.ts` is the only module that imports the `pg` driver at runtime, opens
  a connection, starts a transaction or calls
  `set_config('app.tenant_id', ...)`.
- Everything else asks `forTenant(tenant, run)` for a tenant-scoped
  connection, or `withOwnerDatabase` in a script or test only.
- A type-only import (`import type { Client } from "pg"`) is allowed: it
  disappears at build time.

Checked by: `driver-import`, `tenant-setting`, `owner-connection` in
`scripts/check-architecture.sh`.

Why: the tenant is set once per transaction in one place. A second module that
opens a connection could forget it and read every company's rows.

### 2. The company comes from the token

- `src/tenant.ts` resolves the company, user, role and tier from the verified
  token and the auth database. `src/index.ts` is the only caller.
- No tool input schema has an `orgId`, `userId`, `org_id` or `user_id` field.
  The model controls arguments, so a company in an argument could be wrong or
  hostile.
- `src/tenant.ts` is also the only module that reads a user's membership rows
  to resolve the tenant.

Checked by: `tenant-resolution` in the script, and the tool-input test in
`test/architecture.test.ts`.

### 3. State is namespaced by company

- Every KV key and Durable Object name starts with the company, built by
  `tenantKey`, `tenantObjectName`, or an explicit `org:<orgId>:` prefix.
- A list or read whose result depends on the caller is returned with
  `cacheScope: "private"`.

Checked by: `company-scoped-state`.

### 4. Auth stays in two modules

- `src/auth.ts` builds the auth handler; `src/index.ts` wires it to routes and
  calls `requireMcpAuth`. No other module builds or bypasses it.
- A tool sees the caller only through the `Tenant` it is given (and, for scope
  checks, the `AuthInfo` the handler attaches).

Checked by: `auth-boundary`.

### 5. Widgets are client-side only

- `widgets/` (the React MCP Apps UI) never imports server code: no `src/`,
  `cloudflare:workers`, `agents` or `@modelcontextprotocol/server`.
- A widget talks to the host only through the MCP Apps bridge, and every tool
  still returns a text summary and structured content, so a client without
  widgets keeps working.

Checked by: `widgets-client-only`.

### 6. Secrets are read, never written

- Secrets come from `env` (Wrangler secrets in production, `.dev.vars`
  locally). They are never committed, logged, put in a span attribute or
  returned in a tool result.
- The audit log records the tool, company, user, duration and outcome, never
  the arguments or the token.

Checked by: review, plus the audit-log tests in `test/security.test.ts` and
`test/observability.test.ts`. The script cannot tell whether a value is a
secret.

### 7. The dashboard composes approved blocks only

- The model may choose blocks (`show_dashboard`, `src/dashboard.ts`) but never
  markup: there is no block that renders model-written HTML or script.
- Every block is filled through a tenant-scoped path: `forTenant`, or an
  existing tenant-scoped service (the draft's Durable Object, the import
  status, the report status, the event query). No block takes a company or user
  ID as input.
- `widgets/dashboard` only lays out the filled blocks with `widgets/lib`; it
  never queries the server or imports server code. Untrusted values are
  rendered as React text.
- The only write a block can start is the form's `create_order`, which goes
  through the normal scope, role and rate checks.

Checked by: review and the dashboard tests in `test/widgets.test.ts`. The
script can prove the widget imports nothing from `src/`, but not that a block
was filled under the tenant.

## What the check cannot catch

See the top comment of `scripts/check-architecture.sh`: it cannot prove that a
transaction sets the tenant before it queries, that a tool checks its scope or
confirms a destructive write, or that data passed through variables stays
inside a boundary. A passing check means the rules that can be searched for
hold; it is not proof that the server is correct.

## Changing a rule

1. Open a change to this file alone, saying why the old rule no longer fits.
2. Get it reviewed and merged.
3. Then change the check and the code, in a separate change.
