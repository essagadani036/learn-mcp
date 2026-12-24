https://learn-mcp-step-19.essagadani.workers.dev/mcp

# Step 19 notes: Generative UI, an intent-driven sales dashboard

(That is the live `/mcp` URL this step's `wrangler.jsonc` is configured for.
Replace it with the URL your deploy actually prints.)

## What this step adds

- **A composable widget library** in `widgets/lib/`: `KpiCard`, `DataTable`,
  `BarChart`, `FormField`/`FormActions` and `ReportView`. Every part takes the
  same props whatever widget renders it, and all text from the database is
  rendered as React text, never as HTML.
- **A dashboard widget** (`widgets/dashboard`) that renders a screen composed of
  approved blocks: KPI cards, a chart, a table, a report, the draft order, an
  import's progress, recent events and a quick order form.
- **`show_dashboard`** (`src/dashboard.ts`), the tool the model calls to compose
  that screen. It takes up to six blocks and fills each one with live,
  tenant-scoped data. It never takes a company or user ID.
- **A dashboard intent section in the `monthly-sales-review` skill**, with the
  ten example intents below, so the model knows when to use one view and when
  to compose several.
- **A dashboard eval** (`evals/dashboard-intents.json`,
  `scripts/eval-dashboard.ts`): 20 prompts with the expected tool, arguments
  and widget.

## Why composed blocks, not generated HTML

The model chooses *which approved parts* to show, never the markup itself (book
lesson 20.10). Every part is built and reviewed once, and the server fills it
with data through `forTenant`, so a new question cannot produce a new unsafe
page. Open-ended HTML generation would put the safety of the screen in the
model's hands on every request.

## Ten example intents and the screen each one gets

| The user asks | Tool | Widget / blocks |
| --- | --- | --- |
| How did we do last quarter? | show_dashboard | Dashboard: kpi, chart (month), table (orders) |
| Show me last quarter's forecast | show_dashboard | Dashboard: kpi (the projection card) |
| Where do sales stand this year? | show_dashboard | Dashboard: kpi |
| Which products sell best? | get_sales_summary | Sales chart (product) |
| Who are our top customers? | get_sales_summary | Sales chart (customer) |
| Show the 10 newest orders | list_orders | Orders table |
| Pending imports and my draft order | show_dashboard | Dashboard: imports, draft |
| Where is my year-end report? | get_report_status | Task status |
| Record an order | open_order_form | Order form |
| Which product is for deep frying? | find_products | No widget |

A forecast is a projection: the server averages the last three months and
labels it "a simple projection, not a promise". The model must never invent a
forecast number.

## Design decisions

- **The server fills the blocks, the widget only lays them out.** The widget
  never queries anything, so the same safety checks (tenant from the token,
  row-level security, scopes) apply to every block.
- **One block schema, shared names.** `src/dashboard.ts` and
  `widgets/lib/dashboard.ts` are kept in step by hand: the widget parser skips a
  block it does not know instead of crashing, so an older widget still renders
  a newer server's screen.
- **The form block is a request, not a permission.** It calls `create_order`
  through the host; the server resolves the company from the token and re-checks
  the customer and products.
- **Read-only by default.** Every block is a read; the only write is the form's
  submit, which goes through the normal `create_order` scope and rate checks.

## The eval

```bash
npm run eval:dashboard -- --dry-run   # validate the 20 prompts, send nothing
npm run eval:dashboard               # needs MCP_URL, MCP_ACCESS_TOKEN, ANTHROPIC_API_KEY
```

The script reads the tool list from the deployed server, asks the model each
prompt, and checks the chosen tool, its arguments and the widget linked to that
tool. Writes `evals/results-dashboard.md`.

Record your manual pass in `evals/results-manual.md`: open each prompt in Claude
and in ChatGPT, and note which widget appeared and whether it was the right one.

## Verified locally

- `npm run build:widgets` builds all five widgets (orders-table, sales-chart,
  order-form, task-status and dashboard).
- `npm run typecheck` passes (`wrangler types`, the server's `tsc` and the
  widgets' `tsc`).
- `npm test`: 14 test files passed, 226 passed and 1 skipped (the
  dedicated-tier test needs `HYPERDRIVE_ENTERPRISE`, which the account's
  Hyperdrive limit does not allow). The suite ran against the real Neon
  database in about 12 minutes.
- `scripts/check-architecture.sh` (run with Git Bash) passes all seven rules.
- `node scripts/eval-dashboard.ts --dry-run` validates the 20 prompts and
  sends nothing.
- `npx wrangler deploy --dry-run --env staging` and `--env production` pass
  with no configuration warnings.
- Not done here: deploying, screenshots in Claude and ChatGPT, and the real
  eval run. Those need your Cloudflare, Neon and client accounts.

## Before you submit

- Deploy as `learn-mcp-step-19`, create its queues
  (`wrangler queues create learn-mcp-step-19-order-imports`,
  `...-order-imports-dlq`, `...-events`, `...-events-dlq`) and its Workflow, and
  put the real `/mcp` URL at the top.
- This copy reuses the account-limited KV, D1 and Hyperdrive bindings from the
  earlier steps because the free plan is full. Create step-19 ones if your plan
  allows, and paste their ids into `wrangler.jsonc`.
- Run the eval and the manual pass in Claude and ChatGPT.
- Add `claude.png` and `chatgpt.png`, showing two different intents producing
  two different dashboard widgets.
- Tag `step-19-done` in GitHub Desktop and submit the form.

## Practice questions

Practice: (write your answers here on one line, for example `Practice: 1 C, 2 D, 3 B, ...`, then check them against the answers at the end of the step README)

## Reflection

- What I learned:
- What was hard, and how I got past it:
- What I will learn next on my own:
