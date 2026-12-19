Live URL: not deployed yet (see Setup below)

# Step 14 notes: Long-running work with MCP Tasks

The step 13 `generate_sales_report` Workflow is now exposed as a standard MCP task (`io.modelcontextprotocol/tasks`). A client that declares the Tasks extension gets a task handle from `start_sales_report`; the task ID is the Workflow instance ID (the `report_id`), so any copy of the stateless Worker can answer `tasks/get` for it. Clients without the extension keep the step 13 start-and-poll tools.

## What was added

- `db/migrations/017_report_tasks.sql`: adds `pending_input jsonb` (the outstanding elicitation), `input_answered_by` and `cancelled_at` to `reports`, plus an index on `(org_id, status)`. The report row is the durable task state.
- `src/tasks.ts`: `createReportTaskStore`, a `TaskStore` backed by Neon and the Workflow binding.
  - `create`: inserts the queued report row and starts the Workflow with the tenant envelope and year in its params.
  - `get`: reads the row only for the task's principal (`[orgId, userId]` as JSON) and maps the Workflow instance status to the task lifecycle: `working`, `input_required` (an outstanding elicitation), `completed` (the published report and its short summary), `failed` (errored/refused) or `cancelled` (terminated or cancelled by the user).
  - `update`: validates the elicitation result, re-checks membership, then sends the `report_confirmed` event to the Workflow and clears the pending input. A user removed while the task waited has the task cancelled instead.
  - `cancel`: terminates the Workflow run and marks the task cancelled.
  - A foreign or guessed task ID gets the same "Task not found" answer as an unknown one, from every method.
- `src/report-workflow.ts`: a new `check report size` step counts the year's orders and, above `REPORT_CONFIRM_ORDER_COUNT` (50), saves an elicitation and waits on `step.waitForEvent("wait for confirmation")`. `applyReportConfirmation` re-checks the starter's membership and only then clears the request and continues; a decline, a timeout or a removed user closes the report.
- `src/server.ts`: builds a per-request `TasksExtension` over the report task store (principal bound to the signed-in company and user), and `start_sales_report` returns `tasks.create(...)` when the client declares the extension. `get_report_status` now points at the TaskStatus widget.
- `widgets/task-status/`: a React widget showing the task's stages, current step, error and, once published, the report's headline totals and top month, product and customer, with a refresh button that calls `get_report_status` again.
- `wrangler.jsonc`: Worker `learn-mcp-step-14`, its own KV namespace, D1 database, queues and Hyperdrive config, plus its own `SALES_REPORT_WORKFLOW` binding (`learn-mcp-step-14-sales-report`).
- `package.json`: `@modelcontextprotocol/server` 2.6.0 (the first release that ships the Tasks extension) and `agents` 0.37.1. The Agents SDK still lists 2.4.0 as its peer version, so the install used `--legacy-peer-deps`; typecheck and the tests run against the single 2.6.0 copy.

## Setup in this environment

| Resource | Name |
| --- | --- |
| Worker | `learn-mcp-step-14` |
| Shared Neon database | `learn_mcp_step_14` |
| Dedicated-tier Neon database | `learn_mcp_step_14_enterprise` |
| Auth D1 database | not created: the account is at the free plan's 10-database limit |
| KV namespace | `learn-mcp-step-14-cache` (`6314a2aa39654dfdae60ea0a5b0b25d7`) |
| Queue | `learn-mcp-step-14-order-imports` |
| Dead-letter queue | `learn-mcp-step-14-order-imports-dlq` |
| Workflow | `learn-mcp-step-14-sales-report` (`SalesReportWorkflow`, binding `SALES_REPORT_WORKFLOW`) |
| Hyperdrive (shared) | `learn-mcp-step-14-db` (`4d931ed0dd3e4bfbaa2ca42b08a19850`, `app_connector` role, query caching off) |

Migrations `001` to `017` are applied to `learn_mcp_step_14` and `learn_mcp_step_14_enterprise` with `npm run db:migrate:all`. Local development and tests connect through the connection strings in the git-ignored `.dev.vars`, which point at the step 14 databases.

Deployment is blocked on the D1 limit: a new sign-in database is needed and the account already has 10. Free a D1 slot (see `docs/costs-and-cleanup.md`, after the old step's grade is in and with an export kept outside the repo), then create the database, apply its auth migrations, upload `BETTER_AUTH_SECRET` and run `npm run deploy`.

The Hyperdrive limit was freed by deleting the enterprise configs of steps 08, 09 and 10 (approved), so `learn-mcp-step-14-db` now exists. Those steps' dedicated-tier demos lose database access; their shared tier is unaffected.

## Why Tasks on top of Workflows

The Tasks extension is the protocol face; the Workflow is the engine that does the durable work. A task outlives the request that starts it, so its state cannot live in memory: this store keeps it in the report row and the Workflow instance, and every `tasks/*` call re-derives the tenant from the signed-in token.

A client that declares Tasks but not elicitation would not be able to answer the large-report confirmation; the Workflow's 7-day wait would then close the report as refused. Every client that supports Tasks today also supports elicitation.

## Tests

- `npm run typecheck`: passes (four widgets, `wrangler types`, `tsc`, `tsc -p tsconfig.widgets.json`).
- `test/query-check.test.ts`: 53 passed; the new report queries stay in the checked list.
- `test/reports.test.ts`: the step 14 tests pass when run by name: starting a report as an MCP task (the handle is the Workflow instance ID and `tasks/get` answers `working`), another company's task ID refused by `tasks/get` and `tasks/cancel` while its run is untouched, a pending confirmation shown as `input_required` and resumed by `tasks/update` (which sends the `report_confirmed` event), cancelling a task terminating its Workflow run, and a user removed while the task waited having it cancelled with no event sent. The step 13 tests in the same file also pass, including the long-year pagination test, which now goes through the confirmation step, and the new decline test.
- The database tests are slow on this machine: each `forTenant` call opens a fresh Neon connection from the Workers test runtime, so `test/reports.test.ts` gives its database tests a 300s timeout (`dbIt`). The full `npm test` suite was not run end to end here; run it on your machine before submitting.
