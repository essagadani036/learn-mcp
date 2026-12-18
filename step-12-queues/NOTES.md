Live URL: https://learn-mcp-step-12.essagadani.workers.dev/mcp

# Step 12 notes: Background work with Queues

`bulk_import_orders` accepts CSV text, records an import and sends batches of up to 50 rows to Cloudflare Queues, returning an import ID at once. The Worker's `queue()` handler consumes the messages in the background, re-checks authority, writes valid orders through the tenant router (with row-level security), and records every row's outcome in `imports` / `import_rows`. `get_import_status` reports progress and failures for the signed-in user's own imports.

## What was added

- `db/migrations/015_order_imports.sql`: adds `orders.import_id` and `orders.import_row` with a unique index on `(org_id, import_id, import_row)`; creates `imports` (status, counters, reason, creator) and `import_rows` (status, order ID or failure reason, keyed by import ID and row number); enables and forces RLS with tenant policies on both tables; grants access to `app_connector`.
- `src/imports.ts`: Zod schemas for `bulk_import_orders`, `get_import_status` and queue messages; a CSV parser (BOM, quoted fields, header/column/row/size limits, CSV line numbers as row numbers); batch planning in groups of 50 with a check against the queue message size limit; row validation; and fixed parameterized SQL (all checked by `test/query-check.test.ts`).
- `src/import-service.ts`:
  - `startOrderImport`: validates the CSV structure, inserts the import, wraps each batch in the tenant envelope (`orgId`, `userId`, `requestId`) and sends messages; if queueing fails the import is marked `failed` with the reason.
  - `consumeImportMessage`: locks the import row, checks the import belongs to the envelope's company and user, re-reads the user's current membership and role from D1 (`currentMembership`), refuses the import with a reason if the user left or the role may not import (anything other than `member`, `admin` or `owner`), then validates and imports each row. Customer/product lookups, order and line inserts, and row outcomes all run in one transaction per message under `forTenant` (RLS). Retried deliveries skip rows already recorded; the unique index on `(org_id, import_id, import_row)` is the final guard against duplicate orders.
  - `consumeDeadLetterMessage`: marks the dead-lettered batch's rows failed with a reason and refreshes progress so the import finishes instead of staying open forever; a refused or failed import keeps its original reason.
  - `getOrderImportStatus`: reads an import only if `created_by` is the caller (and RLS limits it to the caller's company); lists at most the first 10 failed rows and adds counts by reason when more rows failed.
  - `handleQueueBatch`: dispatches a batch to the main or DLQ consumer and acknowledges or retries each message individually.
- `src/tenant.ts`: `tenantTier` and `currentMembership` helpers for background work (which has no request or verified token).
- `src/index.ts`: Worker `queue()` handler calling `handleQueueBatch`.
- `src/server.ts`: `bulk_import_orders` (write annotations, `checkWriteLimit` first, returns `import_id`, `total_rows`, `batches`, status `queued`) and `get_import_status` (read-only annotations). Both take only caller-scoped input.
- `wrangler.jsonc`: Worker `learn-mcp-step-12`, its own KV namespace and D1 database, `ORDER_IMPORTS` producer binding, the `learn-mcp-step-12-order-imports` consumer with `max_batch_size: 5`, `max_batch_timeout: 5`, `max_retries: 3`, `dead_letter_queue: "learn-mcp-step-12-order-imports-dlq"` and `max_concurrency: 2`, and a DLQ consumer with its own retry settings.

## Retry policy

- **Acknowledge (do not retry)**: malformed message bodies, an import that does not belong to the envelope's company or user, an import already in a terminal state, a refused/demoted user, and row-level problems (bad email, product, quantity or date, unknown customer, unknown product). Row problems are written to `import_rows` with a reason the user can fix.
- **Retry**: infrastructure failures such as D1, Hyperdrive or Postgres errors. The whole message transaction rolls back, so completed rows from earlier messages stay committed and rows in this message are written exactly once on retry. After `max_retries`, the message moves to `learn-mcp-step-12-order-imports-dlq`; the DLQ consumer records its rows as failed so the import reports finished.

## Looking ahead: file uploads

Once clients support MCP's File Uploads extension, `bulk_import_orders` would stop taking the CSV as text inside the tool call. The server would return a pre-signed upload URL for a Cloudflare R2 object keyed under the tenant prefix (for example `org:<orgId>:imports:<importId>.csv`), the client would upload the file directly to R2 so the bytes never pass through the model's context, and a follow-up tool call (or an upload-complete notification) would record the import, read the object from R2 and queue the batches. Keeping the R2 key tenant-prefixed means the server can verify the object belongs to the caller's company before reading it, and the existing queue consumer, idempotency and status tools stay the same.

## Setup in this environment

| Resource | Name |
| --- | --- |
| Worker | `learn-mcp-step-12` (deployed) |
| Shared Neon database | `learn_mcp_step_12` |
| Dedicated-tier Neon database | `learn_mcp_step_12_enterprise` |
| Auth D1 database | `learn-mcp-step-12-auth` (`55ff215e-46d8-4867-bf07-b1e33aa53668`) |
| KV namespace | `learn-mcp-step-12-cache` (`32bcd224c4344514a1dbf5abbd3d9d5c`) |
| Queue | `learn-mcp-step-12-order-imports` |
| Dead-letter queue | `learn-mcp-step-12-order-imports-dlq` |
| Hyperdrive (shared) | `learn-mcp-step-12-db` (`cf4f444c686047739d749ee5fd2b5f85`) |

`compatibility_date` is `2026-12-17` because no published `workerd` build supports `2026-12-18` yet (the latest on npm is `1.20261217.1`; newest `wrangler`/`miniflare` pin `1.20261216.1`), and the runtime refuses to start a Worker with a newer date. Update it to `2026-12-18` and rerun `npm test` once a `workerd` release includes that date.

Migrations `001` to `015` are applied to both Neon databases with `npm run db:migrate:all`. Local development and tests connect through the connection strings in the git-ignored `.dev.vars`, which point at the step 12 databases. The D1 auth migrations (`0001_auth.sql`, `0002_tenants.sql`) were applied to the remote `learn-mcp-step-12-auth` database before deploying.

`HYPERDRIVE_ENTERPRISE` is omitted for the same 10-config reason as step 11: a dedicated-tier request (and the queue retry test that uses one) gets the clear "binding is not configured" error.

The account was at the free plan's limit of 10 Hyperdrive configs, so step 06's config (`learn-mcp-step-06-db`) was deleted to make room for `learn-mcp-step-12-db`; the deployed step 06 Worker loses database access until its config is recreated. Then the Worker was deployed with `npm run deploy`, which also attached the two queue consumers, and `BETTER_AUTH_SECRET` was uploaded with `wrangler secret put`. `learn-mcp-step-12-auth` has the D1 migrations applied.

## Tests

- `npm run typecheck`: passes (builds widgets, `wrangler types`, `tsc`, `tsc -p tsconfig.widgets.json`).
- `npm test`: **135 passed, 1 skipped** (136 tests). The skipped test is the existing dedicated-tier retrieval test (its Hyperdrive binding is omitted because of the account's 10-config limit). The new `test/imports.test.ts` covers CSV parsing and limits, row validation, 50-row batch planning and message-size splitting, tool annotations, the write rate limit on `bulk_import_orders`, queueing-batch failures, status privacy across users and companies, wrong-tenant/wrong-user queue messages, mid-import member removal and demotion (`refused` with a reason and no further orders), duplicate delivery (idempotent order counts), unknown customer/product/invalid row reasons, dead-letter queue handling, failure summarization above 10 failed rows, malformed-message acknowledgement and retry on an unavailable database binding. `test/query-check.test.ts` also checks every new import query keeps its explicit `org_id = $1` filter and inserts `org_id`.
- `db/migrations/015_order_imports.sql` was applied with `npm run db:migrate:all` to `learn_mcp_step_12` and `learn_mcp_step_12_enterprise`.

## Practice questions

Practice: (write your answers here on one line, for example `Practice: 1 A, 2 B, ...`, then check them against the answers at the end of the step README)

## Reflection

Add these three lines before submitting, in your own words:

- What I learned:
- What was hard, and how I got past it:
- What I will learn next on my own:
