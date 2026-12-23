Live URL: https://learn-mcp-step-16.essagadani.workers.dev/mcp

# Step 16 notes: Security Hardening

This step hardens Stockroom's sales assistant with a written threat model
(`SECURITY.md`), per-tool scopes, sealed confirmations for every destructive
tool, strict input validation, untrusted-data marking, background authority
re-checks, per-user limits and an audit log. The server still exposes the same
24 tools, two skills and four widgets as step 15.

## What was added

- `SECURITY.md`: assets, attackers, entry points, a ranked risk register with
  each fix and its proving test, cross-tenant and stale-authority coverage,
  the tool scope/confirmation table, secret inventory and rotation steps, and
  known limits.
- `src/security.ts`:
  - `SCOPES` (`mcp:read`, `mcp:write`, `mcp:admin`) and `scopeFor()` wrapping
    the MCP SDK v2 `requireScopes` check, so a token without the scope gets a
    403 challenge.
  - `confirmationCodec()` builds `createRequestStateCodec` with
    `CONFIRMATION_SECRET` (refuses missing/short secrets), a 5-minute TTL and
    binds the sealed state to the MCP method and OAuth `clientId`.
  - `confirmAction()` asks through form-mode elicitation (`inputRequired` with
    `requestState` and a confirmation form) when the client declares
    elicitation capability, and otherwise returns a sealed
    `confirmation_token` for the two-call fallback. The HMAC payload binds
    company, user, tool, a SHA-256 digest of the canonical arguments and the
    expected typed answer (word, order ID, member email or document ID). A
    changed, tampered, expired, wrong-answer or cross-company retry is refused
    and nothing is written. Refusals do not echo tokens.
  - `untrusted()` wraps company and outsider text in `UNTRUSTED DATA ...
    <<<UNTRUSTED ... UNTRUSTED>>>` markers.
- `src/server.ts`: scopes on all 24 tools; confirmations on `clear_draft`
  (`CLEAR`), `submit_draft` (draft ID), `bulk_import_orders` (`IMPORT`),
  `approve_report` (run ID), `remove_member` (member email) and
  `add_policy_document` (document ID); `untrusted()` around database, import,
  report, event, member, settings, playbook, retrieval and product text; tight
  Zod limits everywhere (no org/user fields, `.strict()` schemas).
- `src/orders.ts`: `isoDate` now rejects impossible dates like `2026-02-30`;
  summary date ranges must be ordered.
- `src/imports.ts`: CSV parsing stays strict (header, quoting, 100,000-char
  file limit, 2,000 rows, 1,000-char cells) and runs before the confirmation
  prompt.
- `src/mcp.ts`: per-user request limit (120 tool calls/min) before every
  `tools/call`, plus one structured `audit.tool_call` log line per tool call
  (company, user, tool, status, outcome, duration; never arguments or tokens).
- `src/audit.ts`: the audit line builder and outcome reader.
- `src/rate-limit.ts` and `src/user-state.ts`: separate request and write
  counters (`request-rate-limit`, `write-rate-limit`) in each user's
  `UserState` Durable Object; both fail closed; 429 responses include
  `Retry-After`.
- `src/index.ts`: builds `AuthInfo` from the already-verified token claims and
  passes it to `mcpFetch` so per-tool scope checks run; `requireMcpAuth`
  checks signature, issuer, audience (`${baseUrl()}/mcp`) and expiry; no user
  token is ever forwarded to another service.
- `src/auth.ts`: advertises the three resource scopes to OAuth clients.
- `wrangler.jsonc` / `.dev.vars.example`: Worker, D1, KV, queues, Workflow,
  Hyperdrive and secrets documented for step 16. `CONFIRMATION_SECRET` is a
  new Wrangler secret (put it in `.dev.vars` for local work).
- `vitest.config.ts`: injects a test-only `CONFIRMATION_SECRET`.
- Tests: `test/security.test.ts` (new), `test/auth.test.ts` and existing
  suites updated with `CONFIRMATION_SECRET` auto-confirmation helpers and
  wrong-audience/issuer/expiry coverage.

## Design choices

- **Elicitation plus fallback.** Clients that advertise the elicitation
  capability in the 2026-07-28 client-capabilities `_meta` get a form-mode
  `inputRequired` request. Other clients get a summary and sealed
  `confirmation_token`, and the second call must send it back. Both paths use
  the same signed payload and checks, so a client cannot escape a confirmation
  by claiming no elicitation support.
- **One codec, bound tight.** The MCP SDK's `createRequestStateCodec` does the
  HMAC, expiry and constant-time verification; our bind function covers the
  method and client, and the payload binds company, user, tool, argument hash
  and expected answer. Every field is checked again in `confirmAction`.
- **Two independent guards.** Scopes check the token; role checks read the
  user's current membership and role from D1 on every request. SQL filters
  `org_id` explicitly and row-level security enforces it in the database.
  Background work re-checks membership before each consequential write.
- **Audit without content.** The tool name comes from the `Mcp-Name` header
  and the outcome from the response status/`isError`; the request body is
  never parsed for logging, so arguments and customer data cannot leak into
  logs.

## Client support and manual check

The README notes elicitation became generally available in Claude in November
2026. To check by hand:

1. In Claude (web or Desktop) with the live server connected, call
   `clear_draft` on a draft: a confirmation form appears asking you to type
   `CLEAR`; a wrong word does nothing, the right word clears it.
2. Call `bulk_import_orders` with a small CSV: the form asks you to type
   `IMPORT`; confirm and then check `get_import_status`.
3. In a client without elicitation, the first destructive call returns a
   summary and sealed `confirmation_token`; call the tool again with the token
   to act. A wrong token or a token from another company is refused.
4. In ChatGPT (custom MCP server), make sure a normal read/write still works
   and capture the same destructive confirmation or fallback flow.

## Setup in this environment

- Deployed at https://learn-mcp-step-16.essagadani.workers.dev (Worker
  `learn-mcp-step-16`, version af15bdba-3172-408d-88f7-5b31eb75065c). The
  Worker's secrets `BETTER_AUTH_SECRET` and `CONFIRMATION_SECRET` are set, and
  the four queues (`learn-mcp-step-16-order-imports` and `-dlq`,
  `learn-mcp-step-16-events` and `-dlq`) were created before the deploy.
  Unauthenticated requests to `/mcp` get a 401 challenge listing the three
  scopes. Still to do: the manual checks in Claude and ChatGPT, and
  `claude.png` / `chatgpt.png`.
- Required Wrangler secrets: `BETTER_AUTH_SECRET`, `CONFIRMATION_SECRET`
  (`wrangler secret put CONFIRMATION_SECRET`). The production Worker uses the
  Hyperdrive connector role and the `AI` binding; never set `DATABASE_URL` or
  another owner connection string as a Worker secret in production.
- Local `.dev.vars` (git-ignored) needs `BETTER_AUTH_SECRET`,
  `CONFIRMATION_SECRET` (32+ bytes), `BETTER_AUTH_URL`,
  `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` and, for the
  database-backed tests and scripts, `DATABASE_URL` (owner connection) and
  `CONNECTOR_DB_PASSWORD`. `ENTERPRISE_DATABASE_URL=` can be left empty so
  typecheck sees the binding name. Copy placeholders from `.dev.vars.example`.
- `wrangler.jsonc` uses `compatibility_date: "2026-12-17"` (the local workerd
  runtime did not start with `2026-12-22`). Resource names are step-16 specific:
  `learn-mcp-step-16`, `learn-mcp-step-16-cache`, `learn-mcp-step-16-auth`,
  `learn-mcp-step-16-order-imports` (+ `-dlq`), `learn-mcp-step-16-events`
  (+ `-dlq`), `learn-mcp-step-16-sales-report`.
- `HYPERDRIVE_ENTERPRISE` is still omitted in this step's `wrangler.jsonc`
  because the account is at the Hyperdrive config limit; the dedicated-tier
  code path and tests are present and get a clear "binding is not configured"
  error until that binding is added.

## Tests

- `npm run typecheck`: passes (builds four widgets, regenerates
  `wrangler types`, `tsc`, `tsc -p tsconfig.widgets.json`).
- `npx vitest run test/security.test.ts`: 18 passed — per-tool scopes (three
  cases), sealed confirmations (eight cases), audit log, request rate limit,
  untrusted data (draft text and outsider-written CSV product name with no
  write), strict input validation, secret hygiene, and tenant-scoped cache
  keys.
- `npx vitest run test/auth.test.ts`: 14 passed — missing token 401 challenge,
  wrong audience, wrong issuer, expired token, valid token reaching the tenant
  check, and five CIMD fetch tests.
- The remaining suites carry the cross-tenant, stale-authority, queue,
  workflow, task, event, widget, retrieval and query checks listed in
  `SECURITY.md`. Run one at a time on a slow connection: a full parallel
  `npm test` can time out a database hook (10s default) when many Workers
  test files share the connection, which shows up as a hook timeout rather
  than a real failure.
  - `npx vitest run test/reports.test.ts`: 21 passed (about 18 minutes here).
  - `npx vitest run test/durable-objects.test.ts`: 8 passed.
  - `npx vitest run test/imports.test.ts`: 18 passed (its database
    `beforeEach` hook now allows 120 seconds instead of the 10-second
    default, which was timing out on slow connections).
- The database-backed tests connect to Neon from the Workers Vitest runtime
  and are slow on this machine; the `Postgres connection error: socket has
  been closed` lines on stderr are retry noise from closed test connections,
  not test failures.

## Practice questions

Practice: (write your answers here on one line, for example `Practice: 1 B, 2 C, 3 B, ...`, then check them against the answers at the end of the step README)

## Project defence

Add your project defence link here when recorded (see `SUBMITTING.md` section 10).

## Reflection

Add these three lines before submitting, in your own words:

- What I learned:
- What was hard, and how I got past it:
- What I will learn next on my own:
