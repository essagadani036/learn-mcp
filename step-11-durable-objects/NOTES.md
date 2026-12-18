Live URL: https://learn-mcp-step-11.essagadani.workers.dev/mcp

# Step 11 notes: Per-user state with Durable Objects

A `UserState` Durable Object, one per signed-in user, holds a draft order built over several messages and the counter behind a per-user write rate limit. The `/mcp` handler stays stateless (`createMcpHandler`); the object is the state. Drafts are cleared by an alarm after 24 hours untouched.

## What was added

- `src/user-state.ts`: the `UserState` Durable Object and `userStateFor(tenant)`. The object name is always `tenantObjectName(tenant)` (`org:<orgId>:user:<userId>`), built from the verified company and user IDs, never from tool input. One object serves one user of one company, so two companies with the same user ID never share drafts or rate-limit counts. SQLite-backed storage; every read-modify-write runs in `ctx.storage.transaction`.
- `src/rate-limit.ts`: `checkWriteLimit(tenant)` spends one token from a fixed one-minute window in the user's object. At most 20 write-tool calls per user per minute; every write tool checks it first. When exceeded it returns a recoverable message with the retry delay and UTC time; read tools keep working. If the check itself fails, the tool fails closed.
- Draft tools in `src/server.ts`: `add_to_draft` (adds products, merges quantities, sets the customer email and/or order date), `view_draft` (read-only), `clear_draft`, and `submit_draft` (validates the draft, saves the order through the shared order logic, clears the draft only after saving). Annotations: `add_to_draft` not read-only/idempotent, `view_draft` read-only, `clear_draft` destructive and idempotent, `submit_draft` idempotent. A draft keeps one customer email and one order date; changing either needs `clear_draft`. Limits: 20 lines, 1–100 units per product.
- `src/order-service.ts`: `createOrderForTenant`, shared by `create_order` and `submit_draft`. It runs inside `forTenant` (transaction + RLS), checks the customer and every product, copies current prices and inserts the order and lines. With a `draftId`, it first reads any order already saved for that draft and otherwise inserts with `on conflict (org_id, draft_id) do nothing`; a retry after a crash between saving and clearing returns the same order with `already_submitted: true` instead of creating a second one.
- `db/migrations/014_draft_idempotency.sql`: adds `orders.draft_id` and a unique index on `(org_id, draft_id)`. Non-draft orders have `draft_id NULL`, which never conflicts.
- `src/orders.ts`: `findOrderByDraft` and `insertOrderWithDraft`, both in `BUSINESS_QUERIES` for the query check.
- `wrangler.jsonc`: `USER_STATE` binding and `new_sqlite_classes: ["UserState"]` migration; `src/index.ts` exports `UserState` from the Worker's main module.

## Alarm

`add_to_draft` sets the alarm to 24 hours after the latest change. When `alarm()` runs it checks the stored `updated_at`: if the draft has not been touched for 24 hours it deletes it and the alarm; if it was touched after the alarm was scheduled it reschedules for the new expiry. `clear_draft` deletes the alarm with the draft. Alarms wake the object even when no requests arrive, so no cron job or tool call is needed.

## Rate limit

The window is fixed: the first write opens a 60-second window and up to 20 writes fit in it; after the window passes the next write starts a new one. Because one object handles a user's calls in turn, two simultaneous write calls can never read the same count. The unit test fires 25 `add_to_draft` calls at once with `Promise.all`: exactly 20 succeed, 5 get the rate-limit error, `view_draft` still works, and another user is not blocked.

## Setup in this environment

| Resource | Name |
| --- | --- |
| Worker | `learn-mcp-step-11` (deployed at `https://learn-mcp-step-11.essagadani.workers.dev`) |
| Shared Neon database | `learn_mcp_step_11` |
| Dedicated-tier Neon database | `learn_mcp_step_11_enterprise` |
| Auth D1 database | `learn-mcp-step-11-auth` (`24a0822c-2d0d-4d78-a878-a16d774c2a1e`) |
| Hyperdrive (shared) | `ced603c83be54f3e8fe41b45b9326b9c` |

Migrations `001` to `014` are applied to both Neon databases with `npm run db:migrate:all`; D1 migrations `0001_auth.sql` and `0002_tenants.sql` are applied to `learn-mcp-step-11-auth`. The `HYPERDRIVE_ENTERPRISE` binding is omitted from `wrangler.jsonc` because the account reached its limit of 10 Hyperdrive configs; a dedicated-tier request gets a clear "binding is not configured" error and the dedicated-tier test is skipped. `.dev.vars` holds this step's secrets and connection strings and is not committed.

## Draft tools

- `add_to_draft`: the customer email is lowercased and kept; adding a product already in the draft increases its quantity; changing the email or order date is refused with advice to `clear_draft` first.
- `view_draft`: returns the draft or `null`, no rate-limit token spent.
- `clear_draft`: never deletes a submitted order; safe when there is no draft (`cleared: false`).
- `submit_draft`: requires a customer email and at least one product. A validation failure leaves the draft in place so it can be fixed; a retry after the order was saved but the draft was not cleared returns the same order with `already_submitted: true` and clears the draft. If clearing fails after saving, the reply says the order was saved and tells the caller to retry `submit_draft`, which is safe.

## Deploying

Deployed on 18 December 2026 (`npm run deploy`):

1. Applied the D1 auth migrations to `learn-mcp-step-11-auth`: `npx wrangler d1 migrations apply learn-mcp-step-11-auth --remote`.
2. Uploaded the Worker secret `BETTER_AUTH_SECRET` with `npx wrangler secret put BETTER_AUTH_SECRET`.
3. Ran `npm run deploy` (builds the widgets, deploys `learn-mcp-step-11` with the `USER_STATE` Durable Object).
4. Smoke-tested the live Worker: `GET /mcp` returns 401 with an auth challenge, and `/.well-known/oauth-protected-resource` returns 200.

## Tests

- `npm run typecheck`: passes (builds widgets, `wrangler types`, `tsc`, `tsc -p tsconfig.widgets.json`).
- `npm test`: **107 passed, 1 skipped** (108 tests). The new `test/durable-objects.test.ts` covers the draft flow over MCP, cross-company same-user-ID isolation, truly simultaneous rate-limit calls, alarm cleanup/reschedule/delete, and tool annotations. `test/server.test.ts` adds database tests for `submit_draft` (order saved and draft cleared, idempotent retry after a simulated crash with one row in `orders`, bad product leaves the draft in place).

## Practice questions

Practice: (write your answers here on one line, for example `Practice: 1 A, 2 B, ...`, then check them against the answers at the end of the step README)

## Reflection

Add these three lines before submitting, in your own words:

- What I learned:
- What was hard, and how I got past it:
- What I will learn next on my own:
