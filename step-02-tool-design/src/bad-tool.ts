// Deliberately bad tool design, kept for comparison with `get_note` in
// `server.ts`. Both fetch one account note by ID, so the first difference the
// model sees is how the tool is advertised.
//
// This file is NOT imported by `index.ts` or `server.ts`, so it never appears
// in `tools/list`. That keeps the deployed server good while the bad design
// stays readable. To observe it, register it in a scratch copy only (see
// `bad-tool-comparison.md`).
//
// Every choice below is wrong on purpose. The comments name the mistake.

import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";

/**
 * Registers the bad version: a vague name, no description, and a loose schema.
 */
export function registerBadTool(server: McpServer): void {
  server.registerTool(
    // Bad: "lookup" names no object and none of the words a user would say
    // ("note"). A client that searches tools by the user's words has nothing
    // to match, and the model cannot tell what this tool looks things up in.
    "lookup",
    {
      // Bad: no title, no description and no annotations. The model is not
      // told when to use the tool, what it returns, or whether it is safe.
      inputSchema: z.object({
        // Bad: every field is optional, so calling the tool with `{}` passes
        // validation even though the handler can do nothing useful with it.
        //
        // Bad: `unknown` tells the model nothing. The JSON Schema for this
        // field is literally `{}`: any type, any shape, no examples.
        query: z.unknown().optional(),

        // Bad: a bare string with no pattern and no format. The model cannot
        // tell a real note ID from a title, a date or a guess, so bad IDs
        // reach the storage layer and fail there instead of at validation.
        id: z.string().optional(),

        // Bad: a second, overlapping way to identify the same note. Which one
        // wins when both are sent? The model has to guess, and different
        // models guess differently.
        noteId: z.string().optional(),

        // Bad: a free-form options bag. Its keys, types and meanings are
        // invisible to the model, so it either invents options or sends none.
        options: z.record(z.string(), z.unknown()).optional(),
      }),
    },
    async (args) => {
      // Bad: the handler quietly picks whichever field was filled in. A
      // free-text `query` such as "Karachi Foods" is treated as a note ID.
      const rawId = args.id ?? args.noteId ?? args.query;
      const id = typeof rawId === "string" ? rawId : String(rawId ?? "");

      // Bad: duplicates the key format instead of using `noteKey()`, so a
      // future change to the key scheme silently stops finding notes. This
      // would not affect tool selection, but it does affect correct calls.
      const stored = await env.NOTES.get(`note:${id}`, "json");

      // Bad: success and failure look the same. A missing note returns the
      // text "null" with `isError` unset, so the model believes the call
      // worked and has no instruction to recover from a wrong ID.
      //
      // Bad: raw JSON in a text block only. No short summary for the user and
      // no `structuredContent`, so a widget cannot rely on the result.
      return {
        content: [{ type: "text" as const, text: JSON.stringify(stored) }],
      };
    },
  );
}
