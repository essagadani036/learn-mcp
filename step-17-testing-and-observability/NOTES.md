Live URL: https://learn-mcp-step-17.essagadani.workers.dev/mcp

# Step 17 notes: Testing, Evals and Observability

This step makes the step-16 server safe to keep changing: it adds an eval set
for tool choice, structured logs and traces for every tool call, a written
architecture with a check that blocks a boundary crossing, and CI that runs
both. The server still exposes the same 28 tools, two skills and four widgets
as step 16.

## What was added

- `evals/tool-choice.json`: 30 realistic prompts from a sales manager and
  sales staff, each with the expected tool, arguments and widget. 18 are
  read-only (they also run with the server attached) and 12 are writes (choice
  only, so nothing is created).
- `scripts/evals.ts` and `npm run evals`: the two-part eval runner.
  - Part 1 reads the tool definitions from the staging server's `tools/list`
    (never from a hard-coded copy), sends every prompt to the Claude API with
    those definitions, and checks the chosen tool and arguments.
  - Part 2 sends the read-only prompts again with the server attached through
    the MCP connector (beta `mcp-client-2026-11-21`), so the tools really run.
    The Messages API returns no MCP Apps UI, so widgets are only checked by
    hand.
  - `--dry-run` validates the eval file and sends nothing; `--part=choice` and
    `--part=connector` run one part. Results go to `evals/results-automated.md`.
- `evals/results-manual.md`: the table for the manual pass in claude.ai (or
  Claude Desktop) and ChatGPT, one row per prompt, tool and widget pass/fail.
- `src/observability.ts`: `withSpan(name, attributes, run)`, a small wrapper
  over `tracing.enterSpan` from `cloudflare:workers`. It records attributes,
  sets ok/error status, records the exception and rethrows unchanged. Spans
  carry names, counts and outcomes only: no arguments, customer data or
  tokens.
- `src/audit.ts`: the audit line now also has an `errorType`
  (`rate_limited`, `unauthorized`, `invalid_input`, `unknown_tool`,
  `protocol_error`, `input_required`, `tool_error`, `server_error`), from the
  response status and shape. `auditResult()` replaced `auditOutcome()` and
  reads the body from a clone, keeping only the code or `isError` flag, never
  the message.
- `src/mcp.ts`: one `mcp.request` span per exchange and one `mcp.tool_call` span
  per tool call, with the tool name, method and response status; the audit line
  is written inside them.
- `src/db.ts`: one `db.query` span per connection, with `db.system`,
  `db.transaction`, `db.tier` (tenant queries) or `db.role=owner` (scripts and
  tests). The connection string is never an attribute.
- `src/import-service.ts`: one `queue.message` span per queue message (imports,
  dead letters and events), with the queue name, message ID and body size, and
  the database work nested under it.
- `src/report-workflow.ts`: one `workflow.sales_report` span per run with the
  Workflow name and year, above the Workflows runtime's own step spans.
- `wrangler.jsonc`: `observability.logs` (Workers Logs, invocation logs,
  persisted at 100%) and `observability.traces` (persisted at 100%) turned on.
- `OBSERVABILITY.md`: what is logged (and what is never logged), the span tree,
  where to look in the dashboard, two worked debugging examples, and
  production notes on sampling, retention and alerts.
- `ARCHITECTURE.md`: seven boundaries (one database door, the company from the
  token, company-scoped state, the auth boundary, client-only widgets, secrets,
  and the rules on changing a rule).
- `scripts/check-architecture.sh` and `npm run check:architecture`: checks the
  boundaries a text search can prove and fails, naming the rule, file and line,
  when one is crossed. It fails closed: a missing folder or a failed search is a
  failure, not a pass. Its top comment lists what it cannot catch.
- `test/architecture.test.ts`: the two rules that need a running server: no
  tool input schema has an `orgId`, `userId`, `org_id` or `user_id` field, and
  every widget reference points at a resource the server serves.
- `test/observability.test.ts`: the audit line's shape (tool, company, user,
  duration, outcome, no arguments or token), the error types, the rate-limited
  case, `auditResult()` classification, and `withSpan()` returning values and
  rethrowing errors.
- `.github/workflows/step-17-ci.yml`: runs `npm ci`, typecheck, the tests, the
  architecture check and the eval dry run on every push that touches the step.
  It is at the repository root because GitHub only reads workflows from there.

## Setup in this environment

- Deployed on 2026-12-23 to https://learn-mcp-step-17.essagadani.workers.dev
  (version `4d1fd8df`). `GET /mcp` without a token answers 401 with the
  `WWW-Authenticate` challenge, and `/.well-known/oauth-protected-resource`
  returns the resource document, so the OAuth flow can start from Claude or
  ChatGPT.
- The Worker's secrets `BETTER_AUTH_SECRET` and `CONFIRMATION_SECRET` were set
  with `wrangler secret put` from the values in the git-ignored `.dev.vars`.
  Rotate them (and the connector password) for a real client.
- Four queues were created for the deploy: `learn-mcp-step-17-order-imports`
  (+ `-dlq`) and `learn-mcp-step-17-events` (+ `-dlq`).
- Still to do: capture `claude.png` and `chatgpt.png` after connecting the live
  server in both clients, and fill in the eval results (see below).
- The Cloudflare account is at the free plan's limits (10 D1 databases,
  Hyperdrive configs, KV namespaces), so like step 16 this step reuses step
  15's D1, KV and Hyperdrive IDs in `wrangler.jsonc` (each one is commented
  there). The reused Hyperdrive config points at `learn_mcp_step_15`, so this
  deployment reads step 15's business database; a separate step-17 deployment
  needs `learn-mcp-step-17-*` resources first.
- `npx wrangler deploy --dry-run` bundles the Worker and validates every
  binding (KV, D1, queues, Workflow, Durable Object, Hyperdrive, AI) without
  uploading anything: it passes.
- The local database is `learn_mcp_step_17` on the same Neon project, with
  migrations 001 to 018 applied and the `app_connector` password set. All of it
  is in the git-ignored `.dev.vars`, from `CONNECTOR_DB_PASSWORD` and the two
  local Hyperdrive connection strings to the owner `DATABASE_URL`.
- `wrangler.jsonc` keeps `compatibility_date: "2026-12-17"`: the local workerd
  runtime did not start with a newer date.
- Required Wrangler secrets for the eval runner: none in the Worker. The eval
  script reads `MCP_URL`, `MCP_ACCESS_TOKEN` and `ANTHROPIC_API_KEY` from
  `.dev.vars` (see `.dev.vars.example`), and costs a little per run.

## Architecture check

The normal run:

```text
Architecture check (step 17)
ok   driver-import
ok   tenant-setting
ok   tenant-resolution
ok   company-scoped-state
ok   widgets-client-only
ok   auth-boundary
ok   owner-connection

Architecture check passed.
```

To prove the check blocks a crossing, I added `import { Client } from "pg";`
to `src/server.ts` on purpose (not committed), ran it, and removed the line.
It printed:

```text
Architecture check (step 17)
FAIL driver-import: src/server.ts:4:import { Client } from "pg"; (only src/db.ts may import pg)
...
Architecture check failed: 2 problem(s). See ARCHITECTURE.md for each rule.
```

The second failure in that run was `auth-boundary: the search failed on src`,
because grep ran out of memory in this machine's WSL setup. That is the check
failing closed as designed: a search error is a failure, never a pass. The next
run was clean. On a Linux CI runner this does not happen.

## Tests

Across the runs below, all 14 test files have now run: 220 passed, 1 skipped
(the dedicated-tier test, which needs a Hyperdrive enterprise binding).

- `npm run typecheck`: passes (widgets built, `wrangler types`, `tsc`, and the
  widgets' `tsc`; `scripts/evals.ts` is covered by `scripts/**/*.ts`).
- `npx vitest run test/security.test.ts test/server.test.ts`: 39 passed
  (105 s), against the real Neon database. The `db.query` spans did not change
  what the database code does.
- `npx vitest run test/observability.test.ts test/architecture.test.ts
  test/auth.test.ts test/widgets.test.ts test/durable-objects.test.ts
  test/query-check.test.ts`: 96 passed. One durable-object annotation test
  failed at first because this step's copy of the step-16 tests was older than
  step-16's source (the copy predated a step-16 edit); re-copying the three
  changed test files from step 16 fixed it, and the annotation and report
  metadata tests now pass.
- `npx vitest run test/events.test.ts test/imports.test.ts test/reports.test.ts
  test/skills.test.ts test/retrieval.test.ts test/tenancy/tenant.test.ts`:
  6 files passed, 85 passed, 1 skipped (700 s). The skip is the dedicated-tier
  test, which needs `HYPERDRIVE_ENTERPRISE` (not bound on this account).
- The `Postgres connection error: socket has been closed` lines on stderr are
  retry noise from closed test connections, not test failures.
- The database-backed suites open real Neon connections from the Workers test
  runtime and are slow on this machine (a full run takes over ten minutes).
  In CI without the database secrets they skip and the rest still runs.

## Evals

- `npm run evals -- --dry-run`: loads 30 prompts (18 read-only, 12 write).
- The automated run (both parts) needs `ANTHROPIC_API_KEY`, and a valid
  `MCP_ACCESS_TOKEN` for the now-live server
  (`MCP_URL=https://learn-mcp-step-17.essagadani.workers.dev/mcp`). Neither the
  key nor a token is available in this environment, so it has not been run
  here: no results table is committed yet, and `evals/results-automated.md`
  will be written by the first real run.
- The manual pass in claude.ai (or Claude Desktop) and ChatGPT also needs the
  deployed server and client access; `evals/results-manual.md` is ready to
  fill in.

## Tool set review

The automated results decide this, but before the first run these are the
tools a model could confuse, because their descriptions overlap:

- `get_sales_summary` vs `answer_business_question` vs `list_orders`: all
  answer "how did we do?". Summary is a date range grouped by month, product
  or customer; answer_business_question is a fixed named question;
  list_orders is row-level orders.
- `open_order_form` vs `create_order`: both show the order-form widget; one
  opens it empty, the other saves an order.
- `create_order` vs `add_to_draft` + `submit_draft`: a one-shot order versus a
  draft that survives between messages and is confirmed on submit.
- `get_report_status` vs `get_import_status`: both "is it done?", for different
  objects.
- `list_recent_events` vs `list_my_event_inbox`: the company's events versus
  the signed-in user's delivered inbox.
- `get_company_settings` vs `update_company_settings`: same words, different
  intent (read versus change).

After the first eval run, decide per pair: merge, rename, remove, or sharpen
both descriptions (each saying when to use it and when not to).

## Practice questions

Practice: (write your answers here on one line, for example `Practice: 1 B, 2 C, 3 B, ...`, then check them against the answers at the end of the step README)

## Project defence

Add your project defence link here when recorded (see `SUBMITTING.md` section 10).

## Reflection

Add these three lines before submitting, in your own words:

- What I learned:
- What was hard, and how I got past it:
- What I will learn next on my own:
