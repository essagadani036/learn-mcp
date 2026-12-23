# Observability

Where to look when Stockroom's sales assistant misbehaves. Three signals cover
different questions:

| Signal | Question it answers | Where it comes from |
| --- | --- | --- |
| Logs | What happened in this call? | `console.log` lines, kept by Workers Logs |
| Traces | Where did the time go, across services? | Cloudflare's automatic spans plus ours |
| Metrics | Is it slow or failing overall? | Cloudflare's request, error and CPU metrics |

`wrangler.jsonc` turns on all three (`observability.logs` and
`observability.traces`, each with sampling, persistence and invocation logs).
With them off, the spans in the code still run, but nothing is recorded.

## The structured log line

Every tool call writes one JSON line through `src/audit.ts`:

```json
{"type":"audit.tool_call","at":"2026-12-23T10:00:00.000Z","orgId":"org_...","userId":"user_...","tool":"list_orders","method":"tools/call","status":200,"outcome":"ok","durationMs":412}
```

- `tool` comes from the `Mcp-Name` header, `outcome` and `errorType` from the
  response's status and shape. The request body (the arguments) is never read
  for logging.
- `errorType` is one of `rate_limited`, `unauthorized`, `invalid_input`,
  `unknown_tool`, `protocol_error`, `input_required`, `tool_error` or
  `server_error`, and is absent when the call succeeded. It is a category, not
  a message: messages can quote customer data or SQL.
- Never logged: the access token, tool arguments, customer emails, CSV rows,
  policy text, or the full database error message.

Queue and Workflow failures log their own error lines (with the import or run
ID), and the audit line plus those are what Workers Logs searches.

## The spans

`src/observability.ts` wraps our own stages in `tracing.enterSpan`. One tool
call produces a tree like:

```
mcp.request (mcp.method, mcp.tool, mcp.outcome, mcp.error_type, http.response.status_code)
└── mcp.tool_call (mcp.tool)
    ├── db.query (db.system=postgres, db.transaction, db.tier)
    └── ... Cloudflare's automatic spans: fetch, KV, D1, the AI call
```

Outside a request:

- `queue.message` (messaging.destination.name, messaging.message.id,
  messaging.message.body.size) for each queue message, import or event, with
  its database work nested under it.
- `workflow.sales_report` (workflow.name, workflow.year) around one report run,
  with the Workflows runtime's per-step spans under it.

Attributes carry names, counts and outcomes only: no arguments, customer data
or tokens. So a span is safe to keep and share with a client.

## Finding a problem

1. **Search the logs first.** In the Cloudflare dashboard: Workers & Pages →
   `learn-mcp-step-18` → Logs. Search `"audit.tool_call"` and the tool name, or
   the user or company ID from the report. Locally, `npm run dev` prints the
   same lines, and `npx wrangler tail learn-mcp-step-18` follows the deployed
   Worker.
2. **Read the trace.** Workers & Pages → `learn-mcp-step-18` → Traces, or open
   the trace from a log line. The trace ID is attached to the invocation's
   logs, so a log line leads to its trace. Look for the slow or error span: a
   long `db.query` means Neon or the connection; a long automatic `fetch` span
   means an outside service; a `queue.message` span that ends in error means
   the consumer retried.
3. **Check the metrics.** Workers & Pages → `learn-mcp-step-18` → Metrics:
   requests, errors and CPU time over time. A spike in errors after a deploy is
   the signal to roll back.

### Two worked examples

- *"The report tool said done, but nothing was saved."* Find `start_sales_report`
  in the logs, take its trace, and follow `workflow.sales_report`: is the run
  waiting for approval, refused after the timeout, or failed in a step? The
  Workflow's status in the dashboard shows the same run by `run_id`.
- *"This customer's calls are slow."* Filter the logs by that user ID, take the
  slowest `audit.tool_call`, open its trace, and compare `db.query` with the
  rest. If `db.query` dominates, look at Neon's connection and branch state
  before touching the tool.

## Production notes

- Sampling: the bootcamp keeps 100% of logs and traces
  (`head_sampling_rate: 1`). A busy production Worker lowers it, and keeps all
  errors if its plan allows.
- Retention: Workers Logs keeps lines for its retention window. Ship them to a
  log service (the `destinations` field) if a client needs longer.
- Alerts: watch the error rate and p95 duration per tool in the metrics, and
  alert on a jump, not on a single failed call.
