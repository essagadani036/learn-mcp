# Bad tool vs. good tool: `lookup` and `get_note`

Both tools do the same job in Stockroom's notes server: fetch one account note by its ID. `get_note` is the shipped tool in `src/server.ts`. `lookup` is the deliberately bad version in `src/bad-tool.ts`. The bad file is **not imported anywhere**, so it never appears in `tools/list` and cannot affect the deployed server. It exists only to make the differences visible.

## Side by side

| | `lookup` (bad) | `get_note` (good) |
| --- | --- | --- |
| **Name** | A verb with no object. It never says *what* is looked up. | Verb plus object, and it contains the user's word "note". |
| **Description** | None. The model is told nothing. | Says when to use it, what it returns (the full body), and that `list_notes` is for finding an ID. |
| **Input schema** | Four optional fields: `query: unknown`, `id?: string`, `noteId?: string`, `options?: object`. `{}` is a valid call. | One required `id`, checked against the note ID pattern, with a description saying where to get it. |
| **Overlapping fields** | `id`, `noteId` and `query` all mean "the note", with no rule for which wins. | Exactly one field means one thing. |
| **Output** | Raw JSON in a text block. No summary, no output schema, no structured content. | A short text summary plus `structuredContent` that matches an output schema. |
| **Failure** | A missing note returns the text `null` with `isError` unset, so failure looks like success. | A missing note returns `isError: true` and tells the model to call `list_notes` and retry. |
| **Annotations** | None. | Read-only, idempotent, closed-world. |

## What the model actually sees

The model never reads the handler code. It chooses from the `tools/list` advertisement. For `lookup`, here is what the model is told (abridged):

```json
{
  "name": "lookup",
  "inputSchema": {
    "type": "object",
    "properties": {
      "query": {},
      "id": { "type": "string" },
      "noteId": { "type": "string" },
      "options": { "type": "object", "additionalProperties": {} }
    }
  }
}
```

For `get_note` it is:

```json
{
  "name": "get_note",
  "description": "Get one account note by ID, including its full body. Use this after list_notes when the user wants the details of a specific note.",
  "inputSchema": {
    "type": "object",
    "properties": {
      "id": {
        "type": "string",
        "pattern": "^\\d{13}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$",
        "description": "The note's ID, as returned by create_note or list_notes."
      }
    },
    "required": ["id"],
    "additionalProperties": false
  },
  "annotations": { "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false }
}
```

The good tool also advertises an output schema; the excerpt above leaves it out for length.

## Why the good version gets called correctly more often

1. **It can be found.** Some clients, claude.ai among them, search a connector's tools with the user's own words and show the model only the matches. "Show me the note about Karachi Foods" contains "note"; the name `get_note` and its description contain it too. `lookup` contains neither the word nor a description, so the tool may never be loaded, and the model cannot choose a tool it never sees.

2. **It can be told apart.** The server has four notes tools. `get_note`'s description says when to use it and how it differs from `list_notes` ("after list_notes", "full body"). `lookup` says nothing, so the model cannot rank it against the other three. It either guesses or avoids the ambiguous tool.

3. **The schema forces a usable argument.** `get_note` requires exactly one `id`, documents where IDs come from, and rejects anything that isn't a real note ID *before* the handler runs. `lookup` accepts `{}` — a call that cannot work — and accepts a free-text `query` like `"Karachi Foods"`, which the handler then treats as an ID. Its extra `id`/`noteId` pair turns argument building into a coin flip.

4. **A wrong call comes back with a next step.** Input validation and a missing note both return actionable text: use the ID from `list_notes`, or call `list_notes` to find it. `lookup` returns `null` as ordinary text, so the model believes it succeeded and has no hint to correct itself.

5. **The result is usable twice.** `get_note` returns a short summary for the model and the user plus structured content for a widget. `lookup` returns a JSON blob inside a text block, so the model parses a string and a UI has nothing reliable to bind to.

6. **The host knows it is safe.** `get_note` is marked read-only, so a host can apply a quiet, no-confirmation policy. `lookup` declares nothing, so it cannot be treated as safe even though it only reads.

## Seeing it for yourself

In a scratch copy only, register both tools and deploy locally:

```ts
// src/server.ts, temporarily, for comparison — remove afterwards.
import { registerBadTool } from "./bad-tool";

function registerTools(server: McpServer): void {
  // ...existing tools...
  registerBadTool(server);
}
```

Run `npm run dev`, connect the MCP Inspector, then try these in Claude or ChatGPT:

- "Show me the note about Karachi Foods."
- "What did Ali say about Friday's price list?"
- "Open the note with ID `2026…`." (use a real ID from `list_notes`)

Watch which tool is shortlisted, which arguments are sent, and what happens when the ID is wrong. Expect `get_note` to win the note-specific requests, and `lookup` to get called with plausible-but-wrong input when it is picked at all. Remove `registerBadTool` afterwards: shipping both makes the good tool compete with a vague one, which is exactly the failure the comparison is meant to show.

## Takeaway

The bad version is not "the same tool with less documentation". It is a different interface: unfindable, unrankable, unconstrained and unrecoverable. A name that uses the user's words, a description that states when to use the tool, a tight schema, structured output and honest errors are what turn a working function into a tool the model calls correctly the first time.
