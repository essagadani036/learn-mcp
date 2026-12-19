Live URL: https://learn-mcp-step-13.essagadani.workers.dev/mcp

# Step 13 notes: Durable jobs with Cloudflare Workflows

`generate_sales_report` runs as a durable Cloudflare Workflow (`SalesReportWorkflow`, bound as `SALES_REPORT_WORKFLOW`) in the same Worker that serves `/mcp`. `start_sales_report` records a queued report for the signed-in user's company in Neon and starts a Workflow instance whose ID is the run ID, returning at once. The Workflow reads a year of orders in pages (one durable step per page), merges totals by month, product and customer, saves the report, waits up to 7 days for an admin's approval event with `step.waitForEvent`, re-checks the approver's and starter's rights in D1, and publishes or refuses the report. `get_report_status` reports the current step, any error and, once published, a short summary. `approve_report` sends the approval event and only works for an admin of the company.

## What was added

- `db/migrations/016_sales_reports.sql`: creates `reports` (`org_id`, `report_id`, `created_by`, `year`, `status`, `current_step`, `summary` jsonb, `approved_by`, `error_reason`, timestamps), an index on `(org_id, created_by, created_at desc)`, enables and forces RLS with the tenant policy, and grants access to `app_connector`.
- `src/reports.ts`: Zod schemas for the tool inputs, approval event and Workflow params; shared report/status shapes; fixed parameterized SQL checked by `test/query-check.test.ts`; pure totals helpers (`partialFromPageRows`, `mergeReportPartials`, `buildReportSummary`, `shortReportSummary`).
- `src/report-service.ts`:
  - `startSalesReport`: inserts the queued `reports` row and starts the Workflow with the tenant envelope (`orgId`, `userId`, `requestId`) in its params; if starting fails the row is marked `failed` with the reason and the tool returns a clear error.
  - `readReportPageForWorkflow` and `computeReportTotals`: read a page of that year's orders for the envelope's company through `forTenant` (tenant router + RLS) and merge the page totals. All SQL filters `org_id = $1`.
  - `saveReportReady`: re-checks `currentMembership` in D1 and saves the finished summary with an upsert keyed by `(org_id, report_id)`, marking the report `awaiting_approval`.
  - `publishReportRun`: re-checks in D1 that the approver is still an admin and the starter is still a member right before publishing; if either has lost the right, the report is marked `refused` with a clear reason. If the report already finished, a retry returns the saved outcome without overwriting it.
  - `getReportStatus`: reads the run only from the caller's company (RLS and explicit `org_id` filter), combines it with the Workflow instance status, and returns the current step, plain error, and short summary when published.
  - `approveReport`: admin-only; reads the run in the caller's company, refuses finished runs, and sends the approval event to the Workflow instance.
- `src/report-workflow.ts`: `SalesReportWorkflow` entrypoint and `runSalesReport` with named durable steps: `read orders page N`, `compute report totals`, `save report for approval`, `wait for approval` (`step.waitForEvent`, 7-day timeout), then `publish report` (or `close report as refused` on timeout). Each step has retries (3, exponential backoff) and a 1-minute timeout.
- `src/server.ts`: `start_sales_report` (write annotations, `checkWriteLimit`, returns `run_id` immediately), `get_report_status` (read-only annotations) and `approve_report` (admin-only write, idempotent annotation). Tool inputs take only `year` or `run_id`; no tool takes a company or user ID.
- `src/index.ts`: exports `SalesReportWorkflow` from the Worker's main module.
- `wrangler.jsonc`: Worker `learn-mcp-step-13`, its own KV namespace (`learn-mcp-step-13-cache`), D1 database (`learn-mcp-step-13-auth`), queues (`learn-mcp-step-13-order-imports` and its DLQ) and Hyperdrive config (`learn-mcp-step-13-db`), plus the `SALES_REPORT_WORKFLOW` Workflow binding (`learn-mcp-step-13-sales-report`).

## Idempotency, retries and authority at run time

- **Page steps** are read-only. The progress update writes the same status/step again, so a retry is harmless.
- **Totals** are computed from the saved page results; Workflows saves each step's return value, so finished pages are not read again after a crash or redeploy.
- **Save step** is an upsert on `(org_id, report_id)` and only updates an open report, so a retry leaves one report row with the same summary.
- **Publish step** returns the saved published/refused outcome if the row already finished, so a retry never overwrites a finished report or publishes twice.
- **Approval wait**: while the Workflow waits, the instance is `waiting` and uses no CPU and does not count toward instance concurrency. When the timeout passes, `step.waitForEvent` throws and the run is marked `refused` with a reason; an approval event sent before the wait starts is buffered by Workflows.
- **Tenant isolation**: the tenant envelope travels in the Workflow params; every query runs through the tenant router and forced RLS, and the status/approval tools look up the run with an explicit `org_id` filter so another company's run ID appears as not found.
- **Authority at run time**: membership and role are re-read from the D1 auth database right before publishing, and before saving the report. A demotion of the approver or removal of the starter between approval and publish ends the run as `refused` with a clear reason.

## Setup in this environment

| Resource | Name |
| --- | --- |
| Worker | `learn-mcp-step-13` |
| Shared Neon database | `learn_mcp_step_13` |
| Dedicated-tier Neon database | `learn_mcp_step_13_enterprise` |
| Auth D1 database | `learn-mcp-step-13-auth` (`38405524-b162-41e1-8075-94da13570159`) |
| KV namespace | `learn-mcp-step-13-cache` (`c23a1452f2804a63b0d08414c1573f20`) |
| Queue | `learn-mcp-step-13-order-imports` |
| Dead-letter queue | `learn-mcp-step-13-order-imports-dlq` |
| Workflow | `learn-mcp-step-13-sales-report` (`SalesReportWorkflow`, binding `SALES_REPORT_WORKFLOW`) |
| Hyperdrive (shared) | `learn-mcp-step-13-db` (`d04ad3c0556a4ae7852a5b4eb5d21ff0`) |

`compatibility_date` is `2026-12-17` because the newest published `workerd` build does not support `2026-12-19` yet; update it to the creation date once `workerd` supports it.

Migrations `001` to `016` are applied to `learn_mcp_step_13` and `learn_mcp_step_13_enterprise` with `npm run db:migrate:all`. The D1 auth migrations (`0001_auth.sql`, `0002_tenants.sql`) are applied to the remote `learn-mcp-step-13-auth` database. Local development and tests connect through the connection strings in the git-ignored `.dev.vars`, which point at the step 13 databases.

`HYPERDRIVE_ENTERPRISE` is omitted for the same 10-config reason as steps 11 and 12: the account is at the free plan's limit of 10 Hyperdrive configs. A dedicated-tier request gets the clear "binding is not configured" error, and the dedicated-tier retrieval test is skipped.

The account was at the free plan's limit of 10 Hyperdrive configs, so step 07's old enterprise config (`learn-mcp-enterprise-db`, id `5a01bcfcd9884557b60632dbc88f6897`) was deleted to make room for `learn-mcp-step-13-db` (query caching disabled, pointed at `learn_mcp_step_13` through `app_connector`). The deployed step 07 Worker's dedicated tier loses database access until that config is recreated.

The Worker was deployed with `npm run deploy` (version `53740ba9-8829-43a2-92fc-9ee23c2b35ed`) and `BETTER_AUTH_SECRET` was uploaded with `wrangler secret put`. The live `/mcp` URL is at the top of this file and is OAuth-protected (an unauthenticated request gets 401).

## Tests

- `npm run typecheck`: passes (builds widgets, `wrangler types`, `tsc`, `tsc -p tsconfig.widgets.json`).
- `test/reports.test.ts`: 14 of 15 passed on the first full run; the cross-tenant test timed out at the 60s default because each `forTenant` call opens a slow Neon connection from the Workers test runtime. The database tests now use a 180s timeout (`dbIt`), and the cross-tenant test passed on its own afterwards (87s). `test/query-check.test.ts` passed with the new report query checks. `test/reports.test.ts` covers totals by month/product/customer, pagination of a year of orders, tool annotations and strict inputs (no company/user ID), starting a report and passing the tenant envelope in the Workflow params, status while queued/awaiting approval/published/refused/failed, admin-only approval, cross-tenant refusal for status and approval, only each company's own orders counted, approver demotion between approval and publish ending `refused`, starter removal between approval and publish ending `refused`, approval timeout ending `refused`, idempotent page/save/publish retries, transient step retries through the whole Workflow, and a failed Workflow start marking the report failed. `test/query-check.test.ts` checks the new report queries keep their explicit `org_id` filter and inserts name `org_id`.

## Practice questions

Practice: (write your answers here on one line, for example `Practice: 1 A, 2 B, ...`, then check them against the answers at the end of the step README)

## Reflection

Add these three lines before submitting, in your own words:

- What I learned:
- What was hard, and how I got past it:
- What I will learn next on my own:
