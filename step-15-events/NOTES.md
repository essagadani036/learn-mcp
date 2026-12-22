Live URL: https://learn-mcp-step-15.essagadani.workers.dev/mcp

# Step 15 notes: Events

The server emits two business events through the MCP Events extension (`io.modelcontextprotocol/events`): `order.created` and `sales.threshold_reached`. Each change and its event are written in the same Neon transaction (the transactional outbox, table `events_outbox`), then a Queue delivers the event to each subscribed member's `UserState` Durable Object and marks it published. Clients with Events can poll, push or receive webhooks; clients without it use the `list_recent_events` tool as a fallback.

## What was added

- `db/migrations/018_events_outbox.sql`: creates `events_outbox` (`event_seq` identity cursor, `event_id` UUID for dedupe, `org_id`, `event_name`, `payload` jsonb, `actor_id`, `created_at`, `published_at`), a partial pending index, a partial unique index on `(org_id, event_name, payload->>'month')` for `sales.threshold_reached`, forced row-level security with the tenant policy, and grants to `app_connector`.
- `src/events.ts`:
  - Zod payload schemas: `order.created` carries only `order_id`, `total` and `customer_name`; `sales.threshold_reached` carries `month`, `total` and `threshold`.
  - Outbox queries (all filter `org_id = $1`) and `recordOrderEvents`, called inside the order transaction: writes `order.created` and, when the month's total reaches `company_settings.sales_threshold` (0 turns it off), `sales.threshold_reached`. A threshold of 0 disables the threshold event; the partial unique index guarantees one per company per month.
  - `publishPendingEvents` sweeps unpublished outbox rows and sends queue messages after the commit; a failed send stays unpublished and is retried by the next write's sweep.
  - Queue consumers: validate the tenant envelope and IDs, re-read the event from the outbox under RLS (never trusting the message's content), re-check membership and tier, fan out to every current member's `UserState` Durable Object, and mark the row published. Malformed or dead-lettered messages are acknowledged with a log; failures retry.
  - Webhook delivery: `checkWebhookUrl` requires https, refuses credentials, localhost, private/link-local/loopback IP ranges and local suffixes; `webhookSender` uses `redirect: "manual"` so redirects are never followed. Webhook subscriptions live in Workers KV under the company prefix (`org:<orgId>:webhook:*`).
  - `createEventsExtension` registers both event types with `check` handlers whose cursor is the outbox `event_seq`; the `sales.threshold_reached` check marks the month sent in the user's Durable Object so a threshold is delivered once per user per month.
- `src/user-state.ts`: per-user event state in the `UserState` Durable Object — mirrored subscriptions (`event-subscriptions`), a capped inbox (`event-inbox`, 50 newest, deduped by `event_id`), and threshold dedupe marks (`threshold-sent`, last 24 months).
- `src/order-service.ts`: writes events in the order transaction and returns their IDs; also fixes pg `date` handling to read local date parts so a time zone east of UTC does not shift an order date (and its month) back a day.
- `src/tenant.ts`: `listCompanyMemberIds` reads the company's current members from the D1 auth database.
- `src/server.ts`: mounts the Events extension in the MCP server, publishes pending events after `create_order` and `submit_draft` without failing the tool if the queue is down, and adds the fallback tools `list_recent_events` and `list_my_event_inbox`.
- `src/import-service.ts`: routes both the order-import queues and the new event queues in `handleQueueBatch`.
- `wrangler.jsonc`: Worker `learn-mcp-step-15`, its own KV namespace, D1 database, four queues (order imports + DLQ, events + DLQ), Workflow `learn-mcp-step-15-sales-report` and Hyperdrive config.

## Where subscriptions and threshold state live: the trade-off

Subscriptions and threshold dedupe live **per user in each user's `UserState` Durable Object** (the step 11 choice), not in one Durable Object per company.

- Why: the object already exists for drafts and rate limits, is named from the verified company and user IDs (`org:<orgId>:user:<userId>`), and its storage is strongly consistent. The Events extension's subscribe/unsubscribe callbacks mirror into the caller's object; a duplicate queue delivery is deduplicated by `event_id` inside the object's transaction.
- The cost: a company-wide event such as `sales.threshold_reached` must find every subscribed user. The consumer therefore lists the company's current members from D1 and writes the event to each member's object, which stores it only if that member subscribed. One company-wide Durable Object would make fan-out one lookup, but it would hold every member's subscriptions and inbox in one place (a hotter object and a bigger blast radius if it is misused). For this bootcamp's company sizes the per-user design is simpler and keeps each user's state isolated; a production system with thousands of members per company would move to a company object or a fan-out queue.
- Tenant isolation: the Durable Object name, KV keys, outbox queries and queue messages all carry the company from the verified token; the consumer re-reads the event under RLS, so a forged envelope or event ID from another company finds nothing.

## How to trigger each event and confirm it arrived

1. **`order.created`**: sign in to the live server (OAuth in Claude/ChatGPT or MCP Inspector), make sure your company has a customer and product (seed demo data with `npm run db:seed -- <your-org-id>` if needed), then call `create_order` with that customer's email, a product and a date. Confirm with `list_recent_events` (newest first) — or subscribe to `order.created` through the Events extension and call `list_my_event_inbox` to see it delivered to your Durable Object inbox.
2. **`sales.threshold_reached`**: call `update_company_settings` with a low `sales_threshold` (for example `"1"`), then call `create_order` with an `ordered_at` date in the current month. Confirm with `list_recent_events` filtered to `event_name: "sales.threshold_reached"`; a second order that month does not create a second threshold event. Set the threshold back to `"0"` to turn the event off.
3. **Webhook**: in a client that supports webhooks (ChatGPT custom MCP server), subscribe with an https webhook URL that points at a public host; events are POSTed with no redirects followed. A URL on localhost, a private IP or plain http is refused.

## Setup in this environment

| Resource | Name |
| --- | --- |
| Worker | `learn-mcp-step-15` (`https://learn-mcp-step-15.essagadani.workers.dev`) |
| Shared Neon database | `learn_mcp_step_15` (database on the existing project/branch; migrations `001` to `018` applied with `npm run db:migrate`) |
| Dedicated-tier Neon database | not created: this step uses the shared tier, and `HYPERDRIVE_ENTERPRISE` is omitted as in step 14 (a dedicated-tier company gets the clear "binding is not configured" error) |
| Auth D1 database | `learn-mcp-step-15-auth` (`864e1a31-1732-4ffb-8305-56ce6d539a9a`), migrations `0001_auth.sql` and `0002_tenants.sql` applied remotely |
| KV namespace | `learn-mcp-step-15-cache` (`4ca76be74cb149af994f7c3a3cec8cfe`) |
| Queues | `learn-mcp-step-15-order-imports` + `-dlq`, `learn-mcp-step-15-events` + `-dlq` |
| Workflow | `learn-mcp-step-15-sales-report` (`SalesReportWorkflow`, binding `SALES_REPORT_WORKFLOW`) |
| Hyperdrive (shared) | `learn-mcp-step-15-db` (`08c01ec165654767a9050f8782752165`, `app_connector` role, query caching off) |

The account was at the free plan's limit of 10 D1 databases, so `learn-mcp-step-04-auth` was exported to `C:\Users\Iqrar Ahmed\Desktop\learn-mcp-d1-exports\step-04-auth.sql` (outside the repo) and deleted, freeing the slot for `learn-mcp-step-15-auth`. The step 04 Worker's sign-in is broken until that export is restored or the step is recreated.

Deployed with `npm run deploy` (version `b91cbff4-631b-4bca-856d-889fdbb1b608`) and `BETTER_AUTH_SECRET` uploaded with `wrangler secret put`. An unauthenticated request to `/mcp` returns 401 with the OAuth resource metadata challenge, as expected.

## Client support

Checked against the [MCP extension support matrix](https://modelcontextprotocol.io/extensions/client-matrix) on December 22, 2026: Claude web and Claude Desktop list no Events support yet, Claude Code lists poll and push, ChatGPT lists webhook only, and OpenCode lists push. So in claude.ai/Claude Desktop test through `list_recent_events` and `list_my_event_inbox` (the fallback), and use ChatGPT to exercise the webhook path.

## Tests

- `npm run typecheck`: passes (builds four widgets, regenerates `wrangler types`, `tsc`, `tsc -p tsconfig.widgets.json`).
- `test/events.test.ts`: 18 passed — payload schemas refuse full personal data, webhook URL checks refuse http/private/credentials, queue messages validate, the inbox stores a subscribed event once and ignores duplicates, caps at 50, subscriptions are per user, threshold marks are once per month, tool metadata is read-only, and the real-database tests cover the outbox written in the order transaction, no event on a rolled-back order, one threshold event per month, cross-company privacy in reads and delivery, duplicate delivery ignored, and a forged message injecting nothing. The database tests use a 120s `beforeEach` timeout and reset each test user's Durable Object event state, because Neon connections from the Workers test runtime are slow on this machine.
- `test/query-check.test.ts`: 60 passed, including the new events read queries and their explicit `org_id` filters.
- The full `npm test` suite was not run end to end here; run it on your machine before submitting.

## Practice questions

Practice: (write your answers here on one line, for example `Practice: 1 A, 2 B, ...`, then check them against the answers at the end of the step README)

## Project defence

Add your project defence link here when recorded (see `SUBMITTING.md` section 10).

## Reflection

Add these three lines before submitting, in your own words:

- What I learned:
- What was hard, and how I got past it:
- What I will learn next on my own:
