# Comprehensive Server Feature Analysis: Tools, Resources, and Prompts

This document reviews every feature planned across the 21 build steps of the bootcamp (plus the capstone) and classifies each as a **Tool**, **Resource**, or **Prompt** according to the MCP 2026-07-28 specification. The classification is based on **who must choose it** — the core control hierarchy of MCP:

| Primitive | Who Chooses | Purpose |
|-----------|-------------|---------|
| **Tool** | The model | Side effects, computations, queries the model runs while fulfilling the user's request |
| **Resource** | The host app (and the user through it) | Read-only data at stable URIs that the host attaches as context; the user chooses via the host's picker/browser |
| **Prompt** | The user | Message templates the user deliberately invokes (e.g., from a slash menu) to start a guided procedure |

---

## Summary of All Features by Step

| Step | Feature | Classification | Chosen By | Rationale |
|------|---------|----------------|-----------|-----------|
| 1 | `greet` | **Tool** | Model | Stateless computation; model decides when to greet |
| 1 | `get_time` | **Tool** | Model | Query with optional parameter; model runs it when user asks for time |
| 2 | `list_notes` | **Tool** | Model | Paged query with cursor; model runs to find notes |
| 2 | `get_note` | **Tool** | Model | Single-record lookup; model calls when it needs full body |
| 2 | `create_note` | **Tool** | Model | Write operation (side effect); only tools can mutate |
| 2 | `delete_note` | **Tool** | Model (host confirms) | Destructive write; `destructiveHint` lets host confirm |
| 3 | `note://{id}` (each note) | **Resource** | Host/User | Stable read-only address; user attaches via host picker |
| 3 | `resources/list` (note list) | **Resource** | Host | Browse view for host; client calls it, not the model |
| 3 | `note://{id}` template | **Resource Template** | Host | Describes the URI pattern; not a fourth primitive |
| 3 | `summarize_notes` | **Prompt** | User | User deliberately starts a summary task; template guides model |
| 3 | `notifications/resources/list_changed` | **Protocol Notification** | Server | Supports resources; not a primitive |
| 4 | OAuth sign-in flow | **Auth Extension** | Host/User | Handled by Better Auth; not an MCP primitive |
| 4 | Company/org context | **Auth Extension** | Server | Resolved from token per request; not a primitive |
| 5 | `list_products`, `get_product` | **Tool** | Model | Paged queries over Neon; model runs to find products |
| 5 | `create_product`, `update_product` | **Tool** | Model | Write operations; validated by Zod schemas |
| 5 | `delete_product` | **Tool** | Model | Destructive; `destructiveHint: true` |
| 6 | Hyperdrive connection | **Infrastructure** | Server | Connection pooling; transparent to primitives |
| 6 | Row-level security policies | **Infrastructure** | Server | Enforced per-transaction; not a primitive |
| 6 | Paginated transactional tools | **Tool** | Model | Same classification; now backed by Neon + Hyperdrive |
| 7 | Tenant context resolution | **Architecture** | Server | Runs once per request; scopes all data access |
| 7 | Cross-tenant test suite | **Test** | Developer | Verifies isolation; not a runtime primitive |
| 8 | `search_by_meaning` | **Tool** | Model | Semantic search with embeddings; model runs to retrieve |
| 8 | pgvector passages in Neon | **Data** | Server | Stored under same RLS; not a primitive |
| 8 | Retrieval question set | **Eval** | Developer | CI measurement; not a runtime primitive |
| 9 | Fixed React widgets (KPI, table, chart) | **MCP App (Widget)** | Model | Model selects widget; tool returns `ui://` resource |
| 9 | `ui://` widget resources | **Resource (ui://)** | Model/Host | Widget payload returned as resource; host renders in sandbox |
| 10 | Shared skill (`monthly-sales-review`) | **Skill (Extension)** | Model | `skills/list` + `resources/read SKILL.md`; model loads on demand |
| 10 | Per-company skills | **Skill (Extension)** | Model | Scoped to caller's org; listed only for that company |
| 11 | Draft order Durable Object | **Durable Object** | Server | Per-user state; named `org:<id>:user:<id>`; not a primitive |
| 11 | Rate limit Durable Object | **Durable Object** | Server | Per-user quota; strongly consistent; not a primitive |
| 12 | Bulk import queue | **Queue** | Server | Background work; messages carry tenant envelope |
| 12 | Import status tool | **Tool** | Model | Model checks job status; reads from Neon |
| 13 | Purchase-order approval Workflow | **Workflow** | Server | Multi-step job with waits; started by tool |
| 13 | Workflow status tool | **Tool** | Model | Model polls status; reads Workflow state |
| 14 | Long-running report Task | **Task (Extension)** | Model/User | Standard face for long work; `tasks/create` + `tasks/get` |
| 14 | Task progress notifications | **Protocol Notification** | Server | Updates via `notifications/tasks/progress` |
| 15 | `stock.low`, `po.approved`, `delivery.received` | **Event (Extension)** | Server | `events/list` + `events/subscribe`; host receives |
| 16 | Elicitation confirmations (delete, spend) | **Elicitation** | User | `input_required` pattern; sealed `requestState` |
| 16 | Threat model & audit log | **Security** | Developer | Documentation + structured logs; not a primitive |
| 17 | Unit/integration tests | **Test** | Developer | Run in Workers runtime; not a runtime primitive |
| 17 | Tool-selection eval set | **Eval** | Developer | Automated via Claude API MCP connector |
| 17 | Structured logs & traces | **Observability** | Server | OpenTelemetry; not a primitive |
| 18 | Staging/production deploy | **Infrastructure** | Developer | CI/CD; not a runtime primitive |
| 19 | Composable widget library | **MCP App (Widget)** | Model | Model composes screen from approved parts |
| 19 | Intent-to-UI mapping (tools/skills) | **Tool + Skill** | Model | Tools return widget data; skills guide procedure |
| 20 | Stripe checkout session | **Tool** | Model | Creates payment link; `destructiveHint: false` |
| 20 | Usage limit check (per call) | **Middleware** | Server | Runs before tool; not a primitive |
| 20 | Directory submission pack | **Distribution** | Developer | Static docs; not a runtime primitive |
| 21 | Capstone: all above + justified extras | **Product** | — | Combines core + chosen extras per client brief |

---

## Detailed Classification by Category

### 1. Tools (Model-Chosen)

**Current (Steps 1–3):**
- `greet` — Pure computation; no side effects; `readOnlyHint: true`
- `get_time` — Query with optional IANA timezone; `idempotentHint: false` (time changes)
- `list_notes` — Paged query (`limit`, `cursor`); `readOnlyHint: true`, `idempotentHint: true`
- `get_note` — Single-record lookup; `readOnlyHint: true`
- `create_note` — Write to KV; `readOnlyHint: false`, `destructiveHint: false`
- `delete_note` — Destructive write; `destructiveHint: true`, `idempotentHint: false` (see note below)

**Planned (Steps 5–21):**
- All CRUD tools for business entities (products, orders, suppliers, purchase orders, stock movements)
- `search_by_meaning` — Semantic search; returns citations + abstains below threshold
- `import_status` — Reads queue/Neon state; `readOnlyHint: true`
- `workflow_status` — Reads Workflow state; `readOnlyHint: true`
- `create_checkout_session` — Stripe; `destructiveHint: false` (user confirms on Stripe page)
- `check_usage_limits` — Not a tool; middleware (see "What Should Move")
- Widget data tools (e.g., `get_sales_kpis`, `get_order_table_data`) — Return structured data for widgets

**Design Notes:**
- Every tool has a Zod 4 `inputSchema` and `outputSchema` wrapped in `z.object(...)`
- Annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) are set correctly
- Errors are returned as `{ content: [{ type: "text", text }], isError: true }` — never thrown
- Tool descriptions are written for the model: specific, actionable, with recovery guidance

**Idempotency Note on `delete_note`:**
> The spec defines `idempotentHint` as "multiple identical requests have the same effect as one." A repeated delete on an already-deleted note leaves the environment unchanged (note stays gone), so `true` would be spec-compliant. The current `false` is a conservative choice; the second call returns a clear "not found" error. This is an annotation decision, not a primitive change.

---

### 2. Resources (Host/User-Chosen)

**Current (Step 3):**
- `note://{id}` — Each note as a read-only resource; `text/plain` MIME type
- `resources/list` via template's `list` callback — Returns all note summaries for host's picker
- `resources/templates/list` — Advertises `note://{id}` pattern

**Planned (Steps 9–21):**
- `ui://widget-name` — MCP Apps widgets returned by tools; host renders in sandboxed iframe
- `SKILL.md` files for Skills over MCP — Read via `resources/read` after `skills/list`
- `events/stream` — Event streams (if Events extension implemented)
- Cached reference data (supplier catalog, settings) — Could be `resource://` URIs for host attachment

**Design Notes:**
- Resources are **read-only**; no side effects
- The model **cannot assume** it can read a resource; the host decides
- Tools and resources **overlap on purpose**: tools are the portable path for the model; resources are the attach-path for the user/host
- `resources/list` is unpaged in the SDK high-level handler; at scale, cap the resource list (recent N) and keep full paging in tools

---

### 3. Prompts (User-Chosen)

**Current (Step 3):**
- `summarize_notes` — Optional `tag` arg; returns message template guiding model to use tools/resources

**Planned (Steps 10–21):**
- **Prompts are rarely used** beyond Step 3. The bootcamp teaches Skills over MCP (Step 10) as the standard for reusable procedures.
- If any prompt is added later, it must be a **user-deliberate invocation** (e.g., "weekly stock check" from a slash menu), not something the model starts on its own.

**Why Prompts Are Rare:**
- Client support for prompt menus is optional and inconsistent
- A prompt is only a message template; it carries no discoverable procedure
- Skills over MCP (`io.modelcontextprotocol/skills`) solves this: model discovers from `skills/list`, loads `SKILL.md` on demand, works across clients

---

### 4. MCP Extensions (Not Primitives)

These are **optional protocol extensions** — not tools/resources/prompts. They have their own lifecycle methods.

| Extension | Method | Classification |
|-----------|--------|----------------|
| **Skills over MCP** | `skills/list`, `resources/read SKILL.md` | Extension (Beta) |
| **Tasks** | `tasks/create`, `tasks/get`, `notifications/tasks/progress` | Extension (GA in Claude) |
| **Events** | `events/list`, `events/subscribe` | Extension (Rolling out) |
| **Elicitation** | `input_required` result pattern | Extension (GA) |
| **MCP Apps** | Tool returns `ui://` resource; host renders | Extension (Standard) |
| **Auth (OAuth)** | Handled by Better Auth; token validated per request | Infrastructure |

---

### 5. Infrastructure & Architecture (Not Primitives)

| Component | Role | Why Not a Primitive |
|-----------|------|---------------------|
| Cloudflare Workers | Runtime | Hosts the server |
| `createMcpHandler` | Entry point | Creates fresh `McpServer` per request |
| Better Auth + D1 | Auth | Resolves org/user/role from token |
| Neon + Hyperdrive | Business data | System of record with RLS |
| pgvector | Semantic search | Inside Neon; same RLS |
| Workers KV | Config/cache/notes (Steps 2–4) | Read-mostly, eventually consistent |
| Durable Objects | Per-user state (drafts, rate limits) | Strong consistency for small state |
| Queues | Background bulk work | At-least-once delivery; idempotent consumers |
| Workflows | Multi-step durable jobs | Ordered steps, waits, retries, status |
| Stripe | Payments | External service; checkout off-chat |
| OpenTelemetry | Logs/traces | Observability |

---

## What Should Move (Improvements & Planned Migrations)

### 1. **Move category filter from prompt into `list_notes` tool** (Queue for Step 5+)

**Current:** `summarize_notes` prompt tells model to page through all notes and filter by category in the prompt template.

**Problem:** Deterministic filter lives in a prompt where the model can forget it; model reads irrelevant notes.

**Fix:** Add optional `category` input to `list_notes` (using same `noteCategory` enum). Prompt passes tag through; tool does the filtering.

**Why not now:** Step 3's contract/tests define `list_notes` without filter. Clean follow-up when Neon-backed tools replace KV tools.

---

### 2. **Move `summarize_notes` prompt → Skill over MCP** (Planned Step 10)

**Current:** Prompt chosen by user from menu; message template guides model.

**Better:** Skill listed via `skills/list`; model loads `SKILL.md` on demand when task needs it.

**Difference:**
| | Prompt | Skill |
|---|--------|-------|
| Who picks | User (from menu) | Model (from name/description) or user |
| When loads | All at once (user invokes) | Progressive: metadata first, full file on demand |
| Cross-client | Depends on prompt UI | Standard extension (resources-based) |

**Caveat:** Skills over MCP is Beta (Claude public beta; ChatGPT partial). Keep prompt as fallback.

---

### 3. **Move delete confirmation → Elicitation** (Planned Step 16)

**Current:** `delete_note` has `destructiveHint: true`; host *may* warn.

**Better:** Tool returns `input_required` with confirmation form; server seals `requestState` (HMAC-bound to org, user, tool, args, expiry). Retry from anyone else refused.

**Why not now:** No auth until Step 4; elicitation needs verified caller.

---

### 4. **Move usage-limit checks out of tools → Middleware** (Step 20)

**Current Plan:** Each tool checks plan limits.

**Better:** Single middleware runs before tool dispatch, reads per-org limits from KV, returns `isError` if exceeded. Tools stay clean.

**Why:** Cross-cutting concern; avoids duplication; easier to audit.

---

### 5. **Move `get_note` large-body response → Resource link** (If body cap grows)

**Current:** Returns full body (≤10,000 chars) in tool result.

**If cap grows:** Return preview + `resource_link: "note://{id}"`. Host attaches resource; tool result stays small.

**Why:** Keeps tool results within context budget; resource is the canonical attachment path.

---

### 6. **Move resource list pagination → Lower-level handler** (At scale)

**Current:** SDK high-level handler calls template's `list` without cursor; `listAllNoteSummaries` pages KV internally and returns all.

**At scale:** Use lower-level handler that honours `resources/list` cursor, or cap resource list to recent N and keep full paging in `list_notes` tool.

---

### 7. **Move per-company skill serving → Tenant-scoped `skills/list`** (Step 10)

**Current Plan:** Skills listed globally.

**Better:** `skills/list` returns only skills for caller's org (shared + per-company). Per-company skills never listed to other orgs. Results returned with `cacheScope: "private"`.

---

### 8. **Move background-work authorization → Handler re-check** (Steps 12–15)

**Current Plan:** Queue/Workflow/Task captures org/user at start.

**Better:** Handler re-checks membership/role in database **right before each consequential action** (write, send, payment, approval). If right is gone → stop, record reason, do nothing.

**Why:** User may be removed/demoted mid-run. Captured role is stale.

---

### 9. **Move widget data fetching → Tools (not widget-internal calls)** (Steps 9, 19)

**Current Plan:** Widget might fetch data directly.

**Better:** Tool returns structured data; widget is pure render. Widget actions (clicks) → tool calls with sealed context. Server re-checks org from token, ignores widget-sent org.

**Why:** Widget runs in sandbox; cannot hold credentials. Server is the authority.

---

## What Should NOT Move

| Feature | Stay As | Reason |
|---------|---------|--------|
| `list_notes`, `get_note` | **Tools** | Portable path for model; clients differ in resource support |
| `note://{id}` | **Resource** | User/host attaches deliberately; model doesn't decide |
| `create_note`, `delete_note` | **Tools** | Writes need validation, annotations, confirmation; resources/prompts are read-only/template-only |
| `summarize_notes` (Step 3) | **Prompt** | User deliberately starts summary; prompt is the primitive for that |
| Widget library | **MCP Apps (ui:// resources)** | Standard extension; model composes from approved parts |
| Tenant context resolution | **Per-request middleware** | Architecture control; not a primitive |
| Row-level security | **Database enforcement** | Not bypassable; not a tool concern |
| Durable Objects | **Per-user state** | Strong consistency; not a primitive |
| Queues/Workflows | **Background runtime** | Not primitives; driven by tools |

---

## Architecture Control Principle

> **Architecture is the control.** When coding agents write most of the code, nobody reads every line. The learner governs the shape of the server instead (Book Lesson 15.10).

From Step 17 onward, each step keeps:
- `ARCHITECTURE.md` — Boundaries (e.g., "only the tenant module opens a transaction or sets the tenant; tools never import the database driver")
- `scripts/check-architecture.sh` — CI gate that fails any change crossing a boundary

**Rule:** Never change a rule and the code it governs in the same change.

---

## Verdict

The classification across the bootcamp is **sound and intentional**:

- **Tools** = model-chosen actions (queries, writes, computations)
- **Resources** = host/user-chosen read-only data at stable URIs (including `ui://` widgets)
- **Prompts** = user-chosen message templates (rare; Step 3 only; superseded by Skills)
- **Extensions** (Skills, Tasks, Events, Elicitation, MCP Apps) = optional protocol layers with their own methods
- **Infrastructure** (Workers, KV, D1, Neon, DO, Queues, Workflows, Stripe) = runtime services, not primitives

The **three planned moves** (category filter → tool, prompt → skill, delete confirmation → elicitation) are **evolution, not correction** — each waits for the capability (auth, Skills extension, Elicitation extension) to exist. None blocks any step's submission.

The **one architectural guard** is the tenant module: all data access scoped to verified org/user, enforced by RLS, with cross-tenant tests passing at every step from Step 7 onward.

---

## Reflection

- **What I learned:** The MCP primitive classification is fundamentally about *control* (who chooses), not *payload*. Tools/resources/prompts overlap by design for portability. Extensions are layered on top, not primitives.
- **What was hard:** Distinguishing "widget as resource" (`ui://`) from "tool returning data for widget" — the tool returns structured data + a `ui://` resource reference; the host renders the widget. The widget itself is not a tool call.
- **What I will learn next:** How Skills over MCP progressive disclosure (`skills/list` → `resources/read SKILL.md`) works in practice across Claude and ChatGPT, and how the elicitation `requestState` sealing binds confirmations to the original caller.