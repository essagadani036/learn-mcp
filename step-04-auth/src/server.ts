import {
  McpServer,
  ResourceNotFoundError,
  ResourceTemplate,
} from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { notePrefix, type Tenant } from "./tenant";

// Notes live in Workers KV, not in module memory.
//
// Cloudflare runs many copies of a Worker and may send the next request to a
// different copy, in a different data centre. A note kept in one copy's memory
// is invisible to the others and disappears when that copy is evicted. KV is a
// shared store every copy can read and write. KV is eventually consistent: a
// new note can take up to a minute to reach other regions, which is fine for
// account notes.

const NOTE_ID_PATTERN =
  /^\d{13}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// 13 digits is enough for Date.now() until the year 2286. Inverting the
// timestamp makes KV's lexicographic key order put the newest notes first.
const MAX_TIMESTAMP = 9_999_999_999_999;

const PREVIEW_LENGTH = 80;

// Validation messages are read by the model, not just by a developer. Each one
// says what was wrong and what to send instead, so the model can correct the
// call rather than give up. The MCP SDK turns a schema failure into a tool
// result with isError: true; these messages keep that result actionable.
const noteCategory = z
  .enum(["sales", "support", "billing", "general"], {
    error: 'Use "sales", "support", "billing" or "general".',
  })
  .describe(
    'The kind of account note: "sales", "support", "billing" or "general".',
  );

const noteId = z
  .string({
    error:
      "The note ID must be a string. Use the id returned by create_note or list_notes.",
  })
  .regex(
    NOTE_ID_PATTERN,
    "That is not a valid note ID. Use the id returned by create_note or list_notes.",
  )
  .describe("The note's ID, as returned by create_note or list_notes.");

const noteSchema = z.object({
  id: z.string().describe("The note's unique ID."),
  title: z.string().describe("The note's short title, at most 100 characters."),
  body: z.string().describe("The note's full text."),
  category: noteCategory,
  createdAt: z.string().describe("When the note was created, as ISO 8601."),
  updatedAt: z
    .string()
    .describe("When the note was last changed, as ISO 8601."),
});

const noteSummarySchema = z.object({
  id: z.string().describe("The note's unique ID."),
  title: z.string().describe("The note's short title, at most 100 characters."),
  category: noteCategory,
  preview: z.string().describe("The first 80 characters of the note."),
  createdAt: z.string().describe("When the note was created, as ISO 8601."),
  updatedAt: z
    .string()
    .describe("When the note was last changed, as ISO 8601."),
});

const noteMetadataSchema = z.object({
  title: z.string(),
  category: noteCategory,
  preview: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

type Note = z.infer<typeof noteSchema>;
type NoteSummary = z.infer<typeof noteSummarySchema>;

const listNotesInput = z
  .object({
    limit: z
      .number({ error: "The limit must be a number between 1 and 50." })
      .int("Use a whole number between 1 and 50.")
      .min(1, "Use a limit between 1 and 50; 10 is a good default.")
      .max(50, "Use a limit of 50 or fewer; 10 is a good default.")
      .default(10)
      .describe("How many notes to return. Defaults to 10; maximum 50."),
    cursor: z
      .string({
        error: "The cursor must be the nextCursor string from list_notes.",
      })
      .min(
        1,
        "The cursor is empty. Leave it out for the first page, or pass the nextCursor from list_notes.",
      )
      .max(
        512,
        "That cursor is too long to be one from list_notes. Leave it out to start from the first page.",
      )
      .optional()
      .describe(
        "The nextCursor from a previous list_notes call. Leave it out for the first page.",
      ),
  })
  .strict();

const listNotesOutput = z.object({
  notes: z.array(noteSummarySchema).describe("The page of note summaries."),
  nextCursor: z
    .string()
    .nullable()
    .describe("Pass this to list_notes for the next page, or null at the end."),
});

const getNoteInput = z.object({ id: noteId }).strict();
const getNoteOutput = z.object({ note: noteSchema });

const createNoteInput = z
  .object({
    title: z
      .string({ error: "The title must be text." })
      .trim()
      .min(
        1,
        "A title is required. Add a short title, such as the account and the topic.",
      )
      .max(
        100,
        "The title is too long. Shorten it to 100 characters or fewer.",
      )
      .describe(
        "A short title, such as the account and the topic, at most 100 characters. Required.",
      ),
    body: z
      .string({ error: "The note body must be text." })
      .trim()
      .min(1, "The note body is required. Add the text to save.")
      .max(
        10_000,
        "The note body is too long. Shorten it to 10,000 characters or fewer.",
      )
      .describe("The full note text. Required."),
    category: noteCategory
      .default("general")
      .describe(
        'The kind of note: "sales", "support", "billing" or "general". Defaults to "general".',
      ),
  })
  .strict();

const createNoteOutput = z.object({ note: noteSchema });

const deleteNoteInput = z.object({ id: noteId }).strict();
const deleteNoteOutput = z.object({
  id: z.string().describe("The ID of the deleted note."),
  deleted: z.boolean().describe("True when the note was deleted."),
});

// Tool failures are results, not exceptions: `isError` tells the model the
// call failed, and the text says what to do next. An exception would become an
// opaque MCP error, which the model cannot recover from.
function toolError(text: string) {
  return {
    content: [{ type: "text" as const, text }],
    isError: true,
  };
}

function noteKey(tenant: Tenant, id: string): string {
  return `${notePrefix(tenant)}${id}`;
}

function newNoteId(): string {
  const inverted = String(MAX_TIMESTAMP - Date.now()).padStart(13, "0");
  return `${inverted}-${crypto.randomUUID()}`;
}

async function readNote(tenant: Tenant, id: string): Promise<Note | null> {
  const stored = await env.NOTES.get(noteKey(tenant, id), "json");
  if (stored === null) return null;
  return noteSchema.parse(stored);
}

// KV keeps a key's metadata (returned by list()) at most 1,024 bytes, so the
// summary stores an 80-character preview rather than the whole body. With the
// 100-character title limit, even four-byte characters leave the metadata
// under that budget (400 + 320 bytes, plus field names and timestamps).
async function writeNote(tenant: Tenant, note: Note): Promise<void> {
  await env.NOTES.put(noteKey(tenant, note.id), JSON.stringify(note), {
    metadata: {
      title: note.title,
      category: note.category,
      preview: note.body.slice(0, PREVIEW_LENGTH),
      createdAt: note.createdAt,
      updatedAt: note.updatedAt,
    },
  });
}

function toSummary(note: Note): NoteSummary {
  return {
    id: note.id,
    title: note.title,
    category: note.category,
    preview: note.body.slice(0, PREVIEW_LENGTH),
    createdAt: note.createdAt,
    updatedAt: note.updatedAt,
  };
}

function summaryFromMetadata(id: string, metadata: unknown): NoteSummary | null {
  const parsed = noteMetadataSchema.safeParse(metadata);
  if (!parsed.success) return null;
  return { id, ...parsed.data };
}

type NotePage = {
  notes: NoteSummary[];
  nextCursor: string | null;
};

// Returns null when KV cannot be read, so list_notes can return a recoverable
// error result instead of letting the exception reach the client.
async function readNotePage(
  tenant: Tenant,
  limit: number,
  cursor: string | undefined,
): Promise<NotePage | null> {
  try {
    const page = await env.NOTES.list({
      prefix: notePrefix(tenant),
      limit,
      ...(cursor === undefined ? {} : { cursor }),
    });

    const notes: NoteSummary[] = [];
    for (const key of page.keys) {
      const id = key.name.slice(notePrefix(tenant).length);
      const summary = summaryFromMetadata(id, key.metadata);

      if (summary !== null) {
        notes.push(summary);
        continue;
      }

      // A note written before metadata was added has no summary in the list
      // result, so read its value instead of dropping it.
      const note = await readNote(tenant, id);
      if (note !== null) notes.push(toSummary(note));
    }

    return {
      notes,
      nextCursor: page.list_complete ? null : page.cursor,
    };
  } catch {
    return null;
  }
}

// resources/list does not take a cursor here, so the template's list callback
// returns every note. KV's own list limit is 1,000 keys per call, so this loop
// pages through until it has them all.
async function listAllNoteSummaries(tenant: Tenant): Promise<NoteSummary[]> {
  const notes: NoteSummary[] = [];
  let cursor: string | undefined;

  do {
    const page = await readNotePage(tenant, 1000, cursor);
    if (page === null) {
      throw new Error("Could not list notes for resources/list.");
    }

    notes.push(...page.notes);
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);

  return notes;
}

/**
 * Builds a fresh MCP server for one request.
 *
 * createMcpHandler calls this for every request, so the tools registered here
 * (and anything they capture) live only as long as that request.
 *
 * `notesChanged` publishes a list-changed notification through the handler's
 * notify controls. Tools call it after a write so clients with an open
 * subscriptions/listen stream can refresh their resource list.
 */
export function createServer(
  tenant: Tenant,
  notesChanged: () => void = () => {},
): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-04",
    version: "1.0.0",
  });

  registerTools(server, tenant, notesChanged);
  registerResources(server, tenant);
  registerPrompt(server);

  return server;
}

/**
 * Registers the server's tools.
 *
 * Every notes tool reads and writes only the caller's own keys, under the
 * company and user from the verified token.
 */
function registerTools(
  server: McpServer,
  tenant: Tenant,
  notesChanged: () => void,
): void {
  server.registerTool(
    "list_notes",
    {
      title: "List notes",
      description:
        "List account notes, newest first, with short summaries. Use this when the user asks what notes exist or wants to find a note by title. Returns a page of notes and a nextCursor; it does not return full note bodies — use get_note for those.",
      inputSchema: listNotesInput,
      outputSchema: listNotesOutput,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ limit, cursor }) => {
      const page = await readNotePage(tenant, limit, cursor);
      if (page === null) {
        return toolError(
          "Could not load the notes. Call list_notes again without a cursor to start from the first page.",
        );
      }

      const { notes, nextCursor } = page;
      const lines = notes.map(
        (note) =>
          `- ${note.title} (${note.category}) — id: ${note.id} — updated: ${note.updatedAt}`,
      );
      const text =
        notes.length === 0
          ? "No notes found."
          : `${lines.join("\n")}${
              nextCursor === null
                ? ""
                : `\n\nMore notes are available. Call list_notes again with cursor "${nextCursor}".`
            }`;

      return {
        content: [{ type: "text", text }],
        structuredContent: { notes, nextCursor },
      };
    },
  );

  server.registerTool(
    "get_note",
    {
      title: "Get a note",
      description:
        "Get one account note by ID, including its full body. Use this after list_notes when the user wants the details of a specific note.",
      inputSchema: getNoteInput,
      outputSchema: getNoteOutput,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      let note: Note | null;
      try {
        note = await readNote(tenant, id);
      } catch {
        return toolError(
          "Could not read the note. Call get_note again; if it keeps failing, call list_notes to check that the note still exists.",
        );
      }

      if (note === null) {
        return toolError(
          `No note has the ID "${id}". Call list_notes to find the right ID, then call get_note again.`,
        );
      }

      return {
        content: [
          {
            type: "text",
            text: `${note.title} (${note.category})\n\n${note.body}`,
          },
        ],
        structuredContent: { note },
      };
    },
  );

  server.registerTool(
    "create_note",
    {
      title: "Create a note",
      description:
        "Create an account note with a title and body. Use this when the user asks to save or record a note about an account. Returns the new note and its ID.",
      inputSchema: createNoteInput,
      outputSchema: createNoteOutput,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ title, body, category }) => {
      const now = new Date().toISOString();
      const note: Note = {
        id: newNoteId(),
        title,
        body,
        category,
        createdAt: now,
        updatedAt: now,
      };

      try {
        await writeNote(tenant, note);
      } catch {
        return toolError(
          "Could not save the note. Nothing was saved; call create_note again to retry.",
        );
      }

      // A new note adds a new resource, so tell clients listening for
      // resource-list changes on this handler about it.
      notesChanged();

      return {
        content: [
          {
            type: "text",
            text: `Created note "${note.title}" with ID ${note.id}.`,
          },
        ],
        structuredContent: { note },
      };
    },
  );

  server.registerTool(
    "delete_note",
    {
      title: "Delete a note",
      description:
        "Delete one account note by ID. Use this only when the user explicitly asks to delete a note; the note cannot be recovered. If you do not have the ID, list_notes can find it.",
      inputSchema: deleteNoteInput,
      outputSchema: deleteNoteOutput,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      let note: Note | null;
      try {
        note = await readNote(tenant, id);
      } catch {
        return toolError(
          "Could not read the note, so nothing was deleted. Call delete_note again; if it keeps failing, call list_notes to check that the note still exists.",
        );
      }

      if (note === null) {
        return toolError(
          `No note has the ID "${id}". Nothing was deleted. Call list_notes to find the right ID, then call delete_note again.`,
        );
      }

      try {
        await env.NOTES.delete(noteKey(tenant, id));
      } catch {
        return toolError(
          "Could not delete the note. It was not deleted; call delete_note again to retry.",
        );
      }

      // The resource is gone, so clients watching the resource list should
      // remove it from their view.
      notesChanged();

      return {
        content: [
          {
            type: "text",
            text: `Deleted note "${note.title}" (${id}).`,
          },
        ],
        structuredContent: { id, deleted: true },
      };
    },
  );

  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "List the people in the caller's company with their roles. Only a company admin may use it; a member gets a clear permission error.",
      inputSchema: z.object({}).strict(),
      outputSchema: z.object({
        members: z.array(
          z.object({
            id: z.string(),
            name: z.string(),
            email: z.string(),
            role: z.string(),
          }),
        ),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      // Hiding a tool from a member's tool list is not a permission: the role
      // is checked here, on every call.
      if (tenant.role !== "admin") {
        return toolError(
          "You need the admin role in this company to list its members (403 Forbidden). Ask a company admin for access.",
        );
      }

      let members: Array<{
        id: string;
        name: string;
        email: string;
        role: string;
      }>;

      try {
        const { results } = await env.AUTH_DB.prepare(
          'SELECT u.id AS id, u.name AS name, u.email AS email, m.role AS role FROM member m JOIN "user" u ON u.id = m."userId" WHERE m."organizationId" = ?1 ORDER BY u.name ASC',
        )
          .bind(tenant.orgId)
          .all<{
            id: string;
            name: string;
            email: string;
            role: string;
          }>();
        members = results ?? [];
      } catch {
        return toolError(
          "Could not load the company's members. Call list_company_members again to retry.",
        );
      }

      const text =
        members.length === 0
          ? "No members found."
          : members
              .map((member) => `- ${member.name} (${member.role}) — ${member.email}`)
              .join("\n");

      return {
        content: [{ type: "text", text }],
        structuredContent: { members },
      };
    },
  );
}

/**
 * Registers each note as a resource at note://{id}, plus the resource
 * template that lets clients list every note.
 *
 * The template's list callback is what resources/list returns, and the read
 * callback is what resources/read returns. Both use the same KV store as the
 * tools, so a note is reachable as a tool or as a resource.
 */
function registerResources(server: McpServer, tenant: Tenant): void {
  const noteTemplate = new ResourceTemplate("note://{id}", {
    list: async () => {
      const notes = await listAllNoteSummaries(tenant);

      return {
        resources: notes.map((note) => ({
          uri: `note://${note.id}`,
          name: note.title,
          description: `${note.category} note, updated ${note.updatedAt}`,
          mimeType: "text/plain",
        })),
      };
    },
  });

  server.registerResource(
    "note",
    noteTemplate,
    {
      title: "Account note",
      description:
        "A saved account note. Read it to attach the note's full text to the conversation.",
      mimeType: "text/plain",
    },
    async (uri, variables) => {
      const id = Array.isArray(variables.id)
        ? variables.id[0]
        : variables.id;

      if (id === undefined) {
        throw new ResourceNotFoundError(uri.href);
      }

      const note = await readNote(tenant, id);
      if (note === null) {
        throw new ResourceNotFoundError(
          uri.href,
          `No note has the ID "${id}". Use resources/list or list_notes to find a current note.`,
        );
      }

      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "text/plain",
            text: note.body,
          },
        ],
      };
    },
  );
}

/**
 * Registers the summarize_notes prompt.
 *
 * A prompt is chosen by the user, not called by the model on its own, so its
 * text tells the model which notes tools and resources to use once the user
 * has picked it.
 */
function registerPrompt(server: McpServer): void {
  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize notes",
      description:
        "Summarize saved account notes, optionally limited to one category. Use when the user asks for a recap of their notes.",
      argsSchema: z.object({
        tag: noteCategory
          .optional()
          .describe(
            'Only summarize notes in this category: "sales", "support", "billing" or "general". Leave it out to summarize every note.',
          ),
      }),
    },
    ({ tag }) => {
      const scope =
        tag === undefined
          ? "all of my saved account notes"
          : `my saved account notes in the "${tag}" category`;
      const filter =
        tag === undefined
          ? ""
          : ` Only include notes whose category is "${tag}"; list_notes has no category filter, so page through the results and skip the rest.`;

      return {
        messages: [
          {
            role: "user" as const,
            content: {
              type: "text" as const,
              text: `Summarize ${scope}.${filter} Use the list_notes tool to find the notes, following nextCursor until you have them all, and get_note to read the full body of each note you summarize. When the user wants a note's full text attached to the conversation, use its note://{id} resource: read it if your client allows that, otherwise ask the user to attach it. Group the summary by account, keep it brief, and finish with the next action for each note. Do not invent details that are not in the notes.`,
            },
          },
        ],
      };
    },
  );
}
