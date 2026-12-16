import { env, exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";

const MCP_URL = "http://example.com/mcp";
const PROTOCOL_VERSION = "2026-07-28";

type Note = {
  id: string;
  title: string;
  body: string;
  category: string;
  createdAt: string;
  updatedAt: string;
};

type NoteSummary = {
  id: string;
  title: string;
  category: string;
  preview: string;
  createdAt: string;
  updatedAt: string;
};

type McpResult = {
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: {
    note?: Note;
    notes?: NoteSummary[];
    nextCursor?: string | null;
    id?: string;
    deleted?: boolean;
  };
  isError?: boolean;
  resources?: Array<{
    uri: string;
    name: string;
    description?: string;
    mimeType?: string;
  }>;
  resourceTemplates?: Array<{
    uriTemplate: string;
    name: string;
    description?: string;
    mimeType?: string;
  }>;
  contents?: Array<{
    uri: string;
    mimeType?: string;
    text?: string;
  }>;
  prompts?: Array<{
    name: string;
    title?: string;
    description?: string;
    arguments?: Array<{
      name: string;
      description?: string;
      required?: boolean;
    }>;
  }>;
  messages?: Array<{
    role: string;
    content: { type: string; text?: string };
  }>;
};

type JsonRpcResponse = {
  jsonrpc: "2.0";
  id: number;
  result?: McpResult;
  error?: { code: number; message: string; data?: unknown };
};

/**
 * Sends one modern (2026-07-28) request through the Worker's own fetch
 * handler, the way a remote MCP client would. `name` is required only for the
 * methods whose params carry a name or URI (tools/call, prompts/get and
 * resources/read), where the standard headers must mirror the body.
 */
async function callMcp(
  method: string,
  params: Record<string, unknown>,
  id: number,
  name?: string,
): Promise<JsonRpcResponse> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": PROTOCOL_VERSION,
    "Mcp-Method": method,
  };

  if (name !== undefined) headers["Mcp-Name"] = name;

  const response = await exports.default.fetch(MCP_URL, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientInfo": {
            name: "vitest",
            version: "1.0.0",
          },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });

  expect(response.status).toBe(200);

  if (response.headers.get("content-type")?.includes("application/json")) {
    return (await response.json()) as JsonRpcResponse;
  }

  // The handler may answer with an SSE stream; the final event carries the
  // response with our id.
  const body = await response.text();
  const messages = body
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map(
      (line) =>
        JSON.parse(line.slice("data:".length).trim()) as JsonRpcResponse,
    );

  const reply = messages.find((message) => message.id === id);
  if (!reply) {
    throw new Error(`No JSON-RPC response for id ${id} in: ${body}`);
  }

  return reply;
}

function callTool(
  name: string,
  args: Record<string, unknown>,
  id: number,
): Promise<JsonRpcResponse> {
  return callMcp("tools/call", { name, arguments: args }, id, name);
}

function readResource(uri: string, id: number): Promise<JsonRpcResponse> {
  return callMcp("resources/read", { uri }, id, uri);
}

function getPrompt(
  name: string,
  args: Record<string, string> | undefined,
  id: number,
): Promise<JsonRpcResponse> {
  return callMcp(
    "prompts/get",
    args === undefined ? { name } : { name, arguments: args },
    id,
    name,
  );
}

async function clearNotes(): Promise<void> {
  let cursor: string | undefined;

  do {
    const page = await env.NOTES.list({ prefix: "note:", cursor });
    await Promise.all(page.keys.map((key) => env.NOTES.delete(key.name)));
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor !== undefined);
}

beforeEach(async () => {
  await clearNotes();
});

describe("notes tools", () => {
  it("creates a note and returns its full record", async () => {
    const response = await callTool(
      "create_note",
      {
        title: "Call with Karachi Foods",
        body: "Ali wants a price list on Friday.",
        category: "sales",
      },
      1,
    );

    expect(response.error).toBeUndefined();
    expect(response.result?.isError).not.toBe(true);

    const note = response.result?.structuredContent?.note;
    expect(note?.id).toMatch(/^\d{13}-/);
    expect(note?.title).toBe("Call with Karachi Foods");
    expect(note?.body).toBe("Ali wants a price list on Friday.");
    expect(note?.category).toBe("sales");
    expect(note?.createdAt).toBe(note?.updatedAt);
  });

  it("lists summaries, newest first, and pages with a cursor", async () => {
    for (const [index, title] of ["First", "Second", "Third"].entries()) {
      const response = await callTool(
        "create_note",
        { title, body: `Body of ${title}` },
        index + 1,
      );

      expect(response.result?.isError).not.toBe(true);
      // Keep the timestamps distinct so the test can check the order.
      await new Promise((resolve) => setTimeout(resolve, 5));
    }

    const firstPage = await callTool("list_notes", { limit: 2 }, 10);
    expect(firstPage.error).toBeUndefined();
    expect(firstPage.result?.isError).not.toBe(true);

    const firstNotes = firstPage.result?.structuredContent?.notes;
    expect(firstNotes).toHaveLength(2);
    expect(firstNotes?.[0]?.title).toBe("Third");
    expect(firstNotes?.[1]?.title).toBe("Second");
    expect(firstNotes?.[0]).not.toHaveProperty("body");
    expect(firstNotes?.[0]?.preview).toBe("Body of Third");

    const cursor = firstPage.result?.structuredContent?.nextCursor;
    if (typeof cursor !== "string") {
      throw new Error("Expected list_notes to return a cursor");
    }

    const secondPage = await callTool("list_notes", { limit: 2, cursor }, 11);
    const secondNotes = secondPage.result?.structuredContent?.notes;
    expect(secondNotes).toHaveLength(1);
    expect(secondNotes?.[0]?.title).toBe("First");
    expect(secondPage.result?.structuredContent?.nextCursor).toBeNull();
  });

  it("gets a note's full body and explains an unknown ID", async () => {
    const created = await callTool(
      "create_note",
      {
        title: "Billing question",
        body: "Ask about the invoice.",
        category: "billing",
      },
      1,
    );

    const id = created.result?.structuredContent?.note?.id;
    if (typeof id !== "string") {
      throw new Error("Expected create_note to return an ID");
    }

    const found = await callTool("get_note", { id }, 2);
    expect(found.result?.isError).not.toBe(true);
    expect(found.result?.structuredContent?.note?.body).toBe(
      "Ask about the invoice.",
    );

    const missing = await callTool(
      "get_note",
      { id: "0000000000000-00000000-0000-4000-8000-000000000000" },
      3,
    );
    expect(missing.error).toBeUndefined();
    expect(missing.result?.isError).toBe(true);
    expect(missing.result?.content?.[0]?.text).toContain(
      "No note has the ID",
    );
    expect(missing.result?.content?.[0]?.text).toContain("list_notes");
  });

  it("deletes a note and reports a missing note on the second delete", async () => {
    const created = await callTool(
      "create_note",
      { title: "Old note", body: "No longer needed." },
      1,
    );

    const id = created.result?.structuredContent?.note?.id;
    if (typeof id !== "string") {
      throw new Error("Expected create_note to return an ID");
    }

    const deleted = await callTool("delete_note", { id }, 2);
    expect(deleted.result?.isError).not.toBe(true);
    expect(deleted.result?.structuredContent?.deleted).toBe(true);

    const again = await callTool("delete_note", { id }, 3);
    expect(again.error).toBeUndefined();
    expect(again.result?.isError).toBe(true);
    expect(again.result?.content?.[0]?.text).toContain(
      "No note has the ID",
    );
    expect(again.result?.content?.[0]?.text).toContain("Nothing was deleted");
    expect(again.result?.content?.[0]?.text).toContain("list_notes");
  });

  it("returns an empty page when there are no notes", async () => {
    const response = await callTool("list_notes", {}, 1);
    expect(response.result?.isError).not.toBe(true);
    expect(response.result?.structuredContent?.notes).toEqual([]);
    expect(response.result?.structuredContent?.nextCursor).toBeNull();
  });

  it("defaults the category to general", async () => {
    const created = await callTool(
      "create_note",
      { title: "No category", body: "Filed as general." },
      1,
    );

    const note = created.result?.structuredContent?.note;
    expect(note?.category).toBe("general");

    const found = await callTool("get_note", { id: note?.id }, 2);
    expect(found.result?.structuredContent?.note?.category).toBe("general");
  });

  it("rejects invalid input with a message the model can act on", async () => {
    const cases: Array<{
      name: string;
      args: Record<string, unknown>;
      expected: string;
    }> = [
      {
        name: "create_note",
        args: { title: "   ", body: "Blank title." },
        expected: "A title is required",
      },
      {
        name: "create_note",
        args: {
          title: "Wrong folder",
          body: "Bad category.",
          category: "urgent",
        },
        expected: 'Use "sales", "support", "billing" or "general".',
      },
      {
        name: "get_note",
        args: { id: "not-a-note-id" },
        expected: "not a valid note ID",
      },
      {
        name: "list_notes",
        args: { limit: 0 },
        expected: "Use a limit between 1 and 50",
      },
    ];

    for (const [index, testCase] of cases.entries()) {
      const response = await callTool(
        testCase.name,
        testCase.args,
        index + 1,
      );

      // Input failures are tool results, not protocol errors, so the model
      // can read them and correct its call.
      expect(response.error).toBeUndefined();
      expect(response.result?.isError).toBe(true);
      expect(response.result?.content?.[0]?.text).toContain(testCase.expected);
    }

    // The schema rejects the call before the handler runs, so nothing is saved.
    const list = await callTool("list_notes", {}, 10);
    expect(list.result?.structuredContent?.notes).toEqual([]);
  });

  it("accepts a 100-character title and rejects 101", async () => {
    // The title limit and the 80-character preview keep the note's KV
    // metadata well under KV's 1,024-byte limit, even at four bytes per
    // character.
    const accepted = await callTool(
      "create_note",
      { title: "a".repeat(100), body: "At the limit." },
      1,
    );
    expect(accepted.result?.isError).not.toBe(true);

    const rejected = await callTool(
      "create_note",
      { title: "a".repeat(101), body: "One character too long." },
      2,
    );
    expect(rejected.error).toBeUndefined();
    expect(rejected.result?.isError).toBe(true);
    expect(rejected.result?.content?.[0]?.text).toContain("title is too long");
  });
});

describe("notes resources", () => {
  it("lists each note as a resource and reads its text back", async () => {
    const created = await callTool(
      "create_note",
      {
        title: "Call with Karachi Foods",
        body: "Ali wants a price list on Friday.",
        category: "sales",
      },
      1,
    );

    const id = created.result?.structuredContent?.note?.id;
    if (typeof id !== "string") {
      throw new Error("Expected create_note to return an ID");
    }

    const listed = await callMcp("resources/list", {}, 2);
    expect(listed.error).toBeUndefined();

    const resource = listed.result?.resources?.find(
      (item) => item.uri === `note://${id}`,
    );
    expect(resource).toBeDefined();
    expect(resource?.name).toBe("Call with Karachi Foods");
    expect(resource?.mimeType).toBe("text/plain");
    expect(resource?.description).toContain("sales note");

    const read = await readResource(`note://${id}`, 3);
    expect(read.error).toBeUndefined();
    expect(read.result?.contents?.[0]?.uri).toBe(`note://${id}`);
    expect(read.result?.contents?.[0]?.mimeType).toBe("text/plain");
    expect(read.result?.contents?.[0]?.text).toBe(
      "Ali wants a price list on Friday.",
    );
  });

  it("lists the note://{id} resource template", async () => {
    const response = await callMcp("resources/templates/list", {}, 1);
    expect(response.error).toBeUndefined();

    const template = response.result?.resourceTemplates?.find(
      (item) => item.uriTemplate === "note://{id}",
    );
    expect(template).toBeDefined();
    expect(template?.mimeType).toBe("text/plain");
  });

  it("returns an empty resource list when there are no notes", async () => {
    const response = await callMcp("resources/list", {}, 1);
    expect(response.error).toBeUndefined();
    expect(response.result?.resources).toEqual([]);
  });

  it("reports an unknown note resource as not found", async () => {
    const uri =
      "note://0000000000000-00000000-0000-4000-8000-000000000000";

    const response = await readResource(uri, 1);
    expect(response.result).toBeUndefined();
    expect(response.error?.code).toBe(-32602);
    expect(response.error?.data).toEqual({ uri });
  });
});

describe("summarize_notes prompt", () => {
  it("lists the prompt with an optional tag argument", async () => {
    const response = await callMcp("prompts/list", {}, 1);
    expect(response.error).toBeUndefined();

    const prompt = response.result?.prompts?.find(
      (item) => item.name === "summarize_notes",
    );
    expect(prompt).toBeDefined();
    expect(prompt?.title).toBe("Summarize notes");

    const tag = prompt?.arguments?.find((argument) => argument.name === "tag");
    expect(tag).toBeDefined();
    expect(tag?.required).not.toBe(true);
  });

  it("tells the model to use the notes tools and resources", async () => {
    const all = await getPrompt("summarize_notes", undefined, 1);
    expect(all.error).toBeUndefined();

    const allText = all.result?.messages?.[0]?.content?.text ?? "";
    expect(allText).toContain("all of my saved account notes");
    expect(allText).toContain("list_notes");
    expect(allText).toContain("get_note");
    expect(allText).toContain("nextCursor");
    expect(allText).toContain("note://{id}");
    expect(allText).toContain("ask the user to attach it");
    expect(allText).not.toContain('the "sales" category');
    expect(allText).not.toContain("Only include notes");

    const sales = await getPrompt("summarize_notes", { tag: "sales" }, 2);
    expect(sales.error).toBeUndefined();

    const salesText = sales.result?.messages?.[0]?.content?.text ?? "";
    expect(salesText).toContain('the "sales" category');
    expect(salesText).toContain(
      'Only include notes whose category is "sales"',
    );
  });
});
