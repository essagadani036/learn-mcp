Live URL: run `npm run deploy`, then put the printed `/mcp` URL here.

# Step 03 notes: Resources and prompts

This Worker is the step 2 notes server plus the other two MCP primitives. Each note is now a resource at `note://{id}`, and the server offers one prompt, `summarize_notes`. The four tools stay, so the same note is reachable as a tool, as a resource and through a prompt.

## The three primitives and who controls them

| Primitive | Who chooses it | What it is here |
| --- | --- | --- |
| Tool | The model | `list_notes`, `get_note`, `create_note` and `delete_note`. The model decides when to call them from their descriptions. |
| Resource | The host app (and the user through it) | Every saved note at `note://{id}`. The host decides whether and how to attach a note: it may show a picker, or include one by its own rules. A resource is not a tool call, so the model cannot assume it can read one on its own. |
| Prompt | The user | `summarize_notes`, with an optional `tag` argument. A person picks it, often from a slash menu, and the server supplies the message template. |

The split matters because each party gets the control it expects. A side effect such as deleting a note stays a tool (the model asks, the app can confirm). Reference data a user wants in context is a resource. A task a user starts deliberately is a prompt.

## Notes as resources

- `src/server.ts` registers one `ResourceTemplate` with the URI pattern `note://{id}`.
- The template's `list` callback reads the same KV keys as `list_notes` and returns one resource per note, with the note title as the resource name and `text/plain` as the MIME type.
- `resources/read` looks up the note by the `{id}` variable and returns the note body as the resource text.
- An unknown ID throws `ResourceNotFoundError`, which the SDK turns into the `-32602` resource-not-found error, with `{ uri }` in the error data. The URI is an address, not a permission; auth arrives in step 4, and every read must then be checked against the caller.
- `resources/templates/list` advertises `note://{id}` so a client can discover the pattern.

The notes tools stay. Clients differ in how (and whether) they show resources, so keeping `list_notes` and `get_note` gives every client a portable path to the same data.

## The summarize_notes prompt

`summarize_notes` takes an optional `tag` argument, limited to the same four categories as a note (`sales`, `support`, `billing`, `general`). Its message tells the model to:

- call `list_notes` to find the relevant notes, following `nextCursor` until it has them all;
- when a tag is given, keep only notes in that category (the `list_notes` tool has no category filter);
- call `get_note` for the full body of each note it summarizes;
- use each note's `note://{id}` resource when the user wants its full text attached to the conversation — the model can read it if the client allows that, otherwise it asks the user to attach it;
- group the summary by account, keep it brief, finish with the next action for each note, and not invent details.

The prompt does not fetch anything itself. A prompt is a message template the user picks; the model still uses the tools and resources to do the work.

## List-changed notifications

`create_note` and `delete_note` call `notesChanged()` after a successful write. `src/index.ts` wires that callback to `handler.notify.resourcesChanged()`, which publishes `notifications/resources/list_changed` on the handler's `subscriptions/listen` bus.

The notification only reaches clients with an open `subscriptions/listen` stream **on the same handler, in the same Worker isolate**. The default bus is an in-memory listener set, not a shared service. Cloudflare can run several copies of the Worker, and a note written in one copy cannot publish to a stream held by another. A client that reconnects, reloads or calls `resources/list` still sees the new note, because KV is shared; only the live push is isolate-local.

That is fine for this step: the data is correct everywhere, the notification is only a freshness hint, and a single low-traffic Worker usually serves the open stream and the write. A production fan-out would need a shared pub/sub layer (for example a Durable Object or a Queue), which later steps can add.

## Watch the notification with two curls

Start the Worker in one terminal:

```bash
cd step-03-resources-and-prompts
npm run dev
```

Wrangler serves the Worker at `http://localhost:8787` by default, so the MCP endpoint is `http://localhost:8787/mcp`. If Wrangler prints a different port (because 8787 was already in use), use that port in both curl commands.

In a second terminal, hold a subscription stream open (leave it running):

```bash
curl --no-buffer --json '{"jsonrpc":"2.0","id":1,"method":"subscriptions/listen","params":{"notifications":{"resourcesListChanged":true},"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientInfo":{"name":"curl","version":"1.0.0"},"io.modelcontextprotocol/clientCapabilities":{}}}}' \
  -H "MCP-Protocol-Version: 2026-07-28" \
  -H "Mcp-Method: subscriptions/listen" \
  http://localhost:8787/mcp
```

The stream first prints an acknowledgement, `notifications/subscriptions/acknowledged`.

In a third terminal, create a note while the stream is open:

```bash
curl --json '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"create_note","arguments":{"title":"Curl demo","body":"Created while the stream was open."},"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientInfo":{"name":"curl","version":"1.0.0"},"io.modelcontextprotocol/clientCapabilities":{}}}}}' \
  -H "MCP-Protocol-Version: 2026-07-28" \
  -H "Mcp-Method: tools/call" \
  -H "Mcp-Name: create_note" \
  http://localhost:8787/mcp
```

The first terminal then prints a `notifications/resources/list_changed` event. Run the same pair with `delete_note` to see the second change. On Windows PowerShell, use `curl.exe` so the `curl` alias does not send the arguments to `Invoke-WebRequest`.

## Tool, resource or prompt? A review of the whole server

The useful test is not "what does this feature return?" but "who must choose it?" The MCP control hierarchy gives the answer:

- **Tool:** the model chooses it from the tool list while working on the user's request.
- **Resource:** the host app chooses it, often through a picker and sometimes by its own inclusion rules, and attaches it as context. The user chooses through the host.
- **Prompt:** the user chooses it deliberately, usually from a menu, and the server returns a message template.

Against that test, every feature in the current server has one right home:

| Feature | Primitive | Chosen by | Why this is the right home |
| --- | --- | --- | --- |
| `list_notes` | Tool | The model | It is a paged query (`limit`, `nextCursor`) that the model runs when it needs to find notes. A resource is a fixed address, not a query with a cursor, and `resources/list` is a browse view for the host rather than a search the model runs. The tool is also the portable path for clients that hide resources (practice question 7). |
| `get_note` | Tool | The model | The model decides when it needs one note's full body as part of a task. It overlaps with `resources/read` on purpose: the tool works in every client, while the resource is the path a user takes to attach a note. The tool's error also tells the model to call `list_notes` when the ID is wrong. |
| `create_note` | Tool | The model | It writes to KV, so it is a side effect. Resources are read-only and prompts are templates; only a tool can do the write. Its schema validates the title, body and category before anything is stored. |
| `delete_note` | Tool | The model, with the host able to confirm | It is destructive and cannot be undone. It stays a tool because the model must act on an explicit user request, and `destructiveHint` lets the host warn or confirm. The annotation is a hint, not a guard; the real confirmation belongs in step 16's elicitation. |
| Each note at `note://{id}` | Resource | The host app or the user | A note is read-only data at a stable address. The user can attach it to the conversation, or the host can include it by its own rules, without the model having to guess that now is the moment to fetch it. `resources/read` returns the body and the resource's name carries the title. This is the primitive for Stockroom's "attach an account's notes" ask. |
| The note list from the template's `list` callback (`resources/list`) | Resource | The host app | `resources/list` is how the host discovers which resources exist; it is the browse view beside the tools. It reads the same KV store as `list_notes`, but the client calls it, not the model, so it belongs to the resource primitive. |
| The `note://{id}` template (`resources/templates/list`) | Resource template | The host app | A template is not a fourth primitive: it is how the resource primitive describes a family of resources with one URI pattern. The client fills in `{id}` when it lists or reads. Without it, every note would need a separate static registration. |
| `summarize_notes` | Prompt | The user | A manager picks it deliberately, optionally with a tag, and the server returns a message template. The user starts the task; the model then uses the tools and resources to carry it out. If the model could start a summary on its own, that would be a tool, not a prompt. |
| `notifications/resources/list_changed` | Neither; a protocol notification | The server | It is not a fourth primitive. It tells clients with an open `subscriptions/listen` stream that the resource list changed after `create_note` or `delete_note`. It supports the resource primitive; the client still calls `resources/list` to see the new list. |

The read tools and the resources overlap on purpose. Resources are application-controlled, and clients differ in whether and how they show them. The tools are the portable path the model can always use; the resources are the path the host and user use to attach context. Removing the tools would break clients that hide resources; removing the resources would lose the attach-a-note feature that is the point of the step.

### What should move?

Nothing has to move to finish step 3: the four tools, the note resources, the prompt and the notification are each in the right primitive. The review did find one improvement worth queueing, and two planned moves for later steps:

1. **Move the category filter from the prompt into `list_notes`.** Today `list_notes` has no category filter, so the `summarize_notes` prompt tells the model to page through every note and keep only the matching ones. That puts a deterministic filter in a prompt, where the model can forget it, and makes the model read notes it will not use. An optional `category` input on `list_notes`, using the same enum as `create_note`, would let the prompt pass its tag through and let the tool do the filtering. I did not change it in this step because the step's contract and tests define `list_notes` without a filter and use the prompt to scope the summary; it is a clean follow-up for a later step, or for a revision of steps 2 and 3 together.
2. **Move `summarize_notes` to a skill in step 10, when the procedure should be reusable.** The prompt is right for this step because the user chooses when to start a summary. But a prompt is only a message template and depends on the client showing a prompt menu. A skill served over MCP lets the model load the procedure when the task needs it. The comparison below explains the difference; this is the planned move for step 10, not a defect in this step.
3. **Move the delete confirmation into an elicitation in step 16, but keep the tool.** The primitive stays a tool; only the interaction changes. A destructive tool should ask the user to confirm through an elicitation, and the server should bind the confirmation to the caller who started the call. That waits for step 16 because this server has no auth yet.

Two smaller follow-ups are about payloads, not primitives:

- **`get_note` could return a resource link instead of a large body.** Today the body is capped at 10,000 characters, so returning it as text is fine. If the cap grows, the tool could return a short preview and a `resource_link` to `note://{id}`, so the host attaches the resource instead of the tool result carrying a copy. The note stays a resource; the tool just points at it.
- **The resource list is unpaged.** `resources/list` supports a cursor at the protocol level, but the SDK's high-level handler used here calls the template's `list` callback without the request cursor and returns the whole list, so `listAllNoteSummaries` pages through KV itself and returns every note. For a small notes store that is fine. At scale, list a capped recent set as resources and keep the full, paged list in `list_notes`, or use a lower-level handler that honours the cursor.

### What I would not move

- **`list_notes` and `get_note` to resources only.** Clients differ in how they show resources, and a server cannot rely on the host attaching the right note. The tools are the portable path, so they stay.
- **`note://{id}` to a tool.** The point is that the host or user attaches a note on purpose, without the model deciding to fetch it. A tool would move that choice back to the model and lose the attach-a-note experience.
- **`create_note` or `delete_note` to a prompt or resource.** Resources are read-only and prompts are templates with no side effects. A write belongs in a tool, with annotations and, later, a confirmation.

### Verdict

In this step the classification is sound. The one improvement I would queue is the category filter moving into `list_notes`; the two planned moves are the prompt's procedure to a skill in step 10 and the delete confirmation to an elicitation in step 16. None of them is a correction that must happen before submitting step 3.

### Other review notes

- `delete_note` sets `idempotentHint: false`. The environment does not change when the same delete is repeated (the note is already gone), so `true` would match the specification's definition and tell a client that a retry after a timeout is safe. The second call still returns a clear "No note has the ID" error, which is about the call, not the environment. This is a one-line annotation decision, not a primitive change; `destructiveHint: true` stays either way.

## Why prompts are rarely used, and how skills differ

Prompts are still in the 2026-07-28 specification and are not deprecated, but they are rarely used in practice. They are user-controlled: a person has to know the prompt exists and pick it, usually from a slash menu or a similar command list. That UI is optional, and clients differ in whether and how they show prompts, so a prompt can be invisible even when the server lists it. A prompt is also only a message template. It carries no procedure the model can discover for itself, and it cannot decide that now is the moment to use it.

A skill served over MCP (step 10) moves that decision to the model and to the host. Skills over MCP is the `io.modelcontextprotocol/skills` extension: the server lists skills with `skills/list`, and the client reads `SKILL.md` and any supporting files with `resources/read`. The host shows the model each skill's name and description, and the model can choose one when the task needs it; the user can also choose one explicitly, depending on the host. Reading a `SKILL.md` does not activate it by itself: the host routes the read through its skill-loading path, checks the file against the manifest, and may ask the user to approve it first.

The difference is in who picks it and when it loads:

| | `summarize_notes` prompt | Skill over MCP (step 10) |
| --- | --- | --- |
| Who picks it | The user, from the client's prompt menu | The model, from the listed name and description; the user may also pick one |
| When it loads | When the user invokes it; the whole message arrives at once | On demand: metadata first, the full `SKILL.md` only when the task needs it (progressive disclosure) |
| What it carries | Messages that start a task | Instructions and optional files for a procedure |
| Across clients | Depends on each client's prompt UI | Standard extension built on resources; any client that implements it can discover the skills the server lists for that caller |

That is why a skill works better across clients for reusable procedures: it does not depend on a client choosing to build a prompt menu, and the user does not have to know the command exists. The caveat is that Skills over MCP is still a Beta extension with support rolling out (Claude has public beta support; ChatGPT is partial), so check the client support matrix rather than assuming every client has it. `summarize_notes` stays a prompt because the choice to start a summary belongs to the user, and a prompt is the primitive for exactly that.

## Run it locally

```bash
cd step-03-resources-and-prompts
npm install
npm run dev
```

To inspect it, start the Inspector and choose **Streamable HTTP**:

```bash
npx @modelcontextprotocol/inspector
```

The CLI form is:

```bash
npx @modelcontextprotocol/inspector --cli http://localhost:8787/mcp \
  --transport http --method resources/list --format json
```

Use the Inspector's **Resources** and **Prompts** tabs to list and read them. In Claude and ChatGPT, the client decides how to show them; if a client hides one, use the tools as the fallback.

## Test and typecheck

```bash
npm test
npm run typecheck
```

`npm test` runs in the Workers runtime with Vitest and Cloudflare's plugin. The tests cover the step 2 tools plus the new resources: creating a note, listing it as a resource, reading its text back, the `note://{id}` template, an empty list, an unknown URI, and the `summarize_notes` prompt with and without a tag. `npm run typecheck` runs `wrangler types` and then `tsc`, so `worker-configuration.d.ts` is regenerated from `wrangler.jsonc`.

## Deploy

```bash
npx wrangler login
npm run deploy
```

The deploy prints the Worker URL, and clients need the `/mcp` path:

```text
https://learn-mcp-step-03.<your-subdomain>.workers.dev/mcp
```

## Notes

- There is still no auth in this step. Anyone with the `/mcp` URL can list, read, create and delete notes, including through the resources. Auth arrives in step 4.
- Notes live in KV under keys that begin with `note:`. The step has its own namespace, `learn-mcp-step-03-notes`, so it does not share data with step 2.
- The KV namespace ID in `wrangler.jsonc` is not a secret; `.dev.vars` is not needed in this step.
- `worker-configuration.d.ts` is generated by `wrangler types`. Rerun `npm run typecheck` after changing `wrangler.jsonc`.

## Reflection

Add these three lines before submitting, in your own words:

- What I learned:
- What was hard, and how I got past it:
- What I will learn next on my own:
