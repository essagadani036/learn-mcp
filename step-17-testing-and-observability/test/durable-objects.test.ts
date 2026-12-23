import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { mcpFetch, type McpRequestHandler } from "../src/mcp";
import { confirmationToken } from "./confirm";
import { tenantObjectName, type Tenant } from "../src/tenant";
import {
  DRAFT_KEY,
  DRAFT_TTL_MS,
  userStateFor,
  type Draft,
} from "../src/user-state";

const MCP_URL = "http://example.com/mcp";
const PROTOCOL_VERSION = "2026-07-28";

// Each test gets its own user, so one test's draft or rate-limit count can
// never leak into another test that shares the same Durable Object namespace.
function makeTenant(name: string): Tenant {
  return {
    userId: `do-user-${name}`,
    orgId: `do-org-${name}`,
    role: "admin",
    tier: "shared",
  };
}

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

type McpResult = {
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
  tools?: Array<{
    name: string;
    annotations?: {
      readOnlyHint?: boolean;
      destructiveHint?: boolean;
      idempotentHint?: boolean;
    };
  }>;
};

type JsonRpcResponse = {
  jsonrpc: "2.0";
  id: number;
  result?: McpResult;
  error?: { code: number; message: string; data?: unknown };
};

async function callMcp(
  handler: McpRequestHandler,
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

  const request = new Request(MCP_URL, {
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

  const response = await handler(request, env, ctx);
  expect(response.status).toBe(200);

  if (response.headers.get("content-type")?.includes("application/json")) {
    return (await response.json()) as JsonRpcResponse;
  }

  const body = await response.text();
  const messages = body
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map(
      (line) => JSON.parse(line.slice("data:".length).trim()) as JsonRpcResponse,
    );

  const reply = messages.find((message) => message.id === id);
  if (!reply) {
    throw new Error(`No JSON-RPC response for id ${id} in: ${body}`);
  }
  return reply;
}

async function callTool(
  handler: McpRequestHandler,
  name: string,
  args: Record<string, unknown>,
  id: number,
): Promise<JsonRpcResponse> {
  const first = await callMcp(
    handler,
    "tools/call",
    { name, arguments: args },
    id,
    name,
  );
  // A destructive tool asks for confirmation first; answer it as a client
  // without elicitation would, by returning the sealed token.
  const token = confirmationToken(first);
  if (token === undefined) return first;
  return callMcp(
    handler,
    "tools/call",
    { name, arguments: { ...args, confirmation_token: token } },
    id,
    name,
  );
}

function toolText(response: JsonRpcResponse): string {
  return response.result?.content?.[0]?.text ?? "";
}

type DraftView = {
  draft_id: string;
  customer_email: string | null;
  ordered_at: string | null;
  items: Array<{ product_name: string; quantity: number }>;
  total_units: number;
  updated_at: string;
};

function draftOf(response: JsonRpcResponse): DraftView {
  return response.result?.structuredContent?.draft as DraftView;
}

describe("draft order tools", () => {
  it("builds, views and clears a draft over several calls", async () => {
    const tenant = makeTenant("draft-flow");
    const handler = mcpFetch(tenant);

    const added = await callTool(
      handler,
      "add_to_draft",
      {
        customer_email: "Orders@Karachi-Foods.example",
        items: [{ product_name: "Rice 25kg", quantity: 2 }],
      },
      1,
    );
    expect(added.result?.isError, toolText(added)).not.toBe(true);
    const first = draftOf(added);
    expect(first.customer_email).toBe("orders@karachi-foods.example");
    expect(first.ordered_at).toBeNull();
    expect(first.items).toEqual([{ product_name: "Rice 25kg", quantity: 2 }]);
    expect(first.total_units).toBe(2);

    const second = await callTool(
      handler,
      "add_to_draft",
      {
        ordered_at: "2026-12-01",
        items: [
          { product_name: "rice 25kg", quantity: 3 },
          { product_name: "Cooking Oil 5L", quantity: 1 },
        ],
      },
      2,
    );
    expect(second.result?.isError, toolText(second)).not.toBe(true);
    const merged = draftOf(second);
    expect(merged.draft_id).toBe(first.draft_id);
    expect(merged.customer_email).toBe("orders@karachi-foods.example");
    expect(merged.ordered_at).toBe("2026-12-01");
    expect(merged.items).toEqual([
      { product_name: "Rice 25kg", quantity: 5 },
      { product_name: "Cooking Oil 5L", quantity: 1 },
    ]);
    expect(merged.total_units).toBe(6);

    // A draft holds one customer email and one order date; changing them
    // needs clear_draft instead of silently replacing them.
    const conflict = await callTool(
      handler,
      "add_to_draft",
      {
        customer_email: "someone-else@example.com",
        items: [{ product_name: "Cooking Oil 5L", quantity: 1 }],
      },
      3,
    );
    expect(conflict.result?.isError).toBe(true);
    expect(toolText(conflict)).toContain("clear_draft");

    const viewed = await callTool(handler, "view_draft", {}, 4);
    expect(viewed.result?.isError).not.toBe(true);
    expect(draftOf(viewed)).toEqual(merged);

    const cleared = await callTool(handler, "clear_draft", {}, 5);
    expect(cleared.result?.isError).not.toBe(true);
    expect(cleared.result?.structuredContent).toEqual({ cleared: true });

    // Clearing again is safe and reports that there was nothing to clear.
    const clearedAgain = await callTool(handler, "clear_draft", {}, 6);
    expect(clearedAgain.result?.isError).not.toBe(true);
    expect(clearedAgain.result?.structuredContent).toEqual({ cleared: false });

    const empty = await callTool(handler, "view_draft", {}, 7);
    expect(empty.result?.structuredContent).toEqual({ draft: null });

    const noDraft = await callTool(handler, "submit_draft", {}, 8);
    expect(noDraft.result?.isError).toBe(true);
    expect(toolText(noDraft)).toContain("no draft order");
  });

  it("explains a draft that is missing a customer email and keeps it", async () => {
    const tenant = makeTenant("draft-no-email");
    const handler = mcpFetch(tenant);

    const added = await callTool(
      handler,
      "add_to_draft",
      { items: [{ product_name: "Rice 25kg", quantity: 1 }] },
      1,
    );
    expect(added.result?.isError, toolText(added)).not.toBe(true);

    const submit = await callTool(handler, "submit_draft", {}, 2);
    expect(submit.result?.isError).toBe(true);
    expect(toolText(submit)).toContain("no customer email");

    const viewed = await callTool(handler, "view_draft", {}, 3);
    const draft = draftOf(viewed);
    expect(draft.items).toEqual([{ product_name: "Rice 25kg", quantity: 1 }]);
    expect(draft.customer_email).toBeNull();
  });

  it("sets the right annotations on the draft tools", async () => {
    const handler = mcpFetch(makeTenant("draft-annotations"));
    const response = await callMcp(handler, "tools/list", {}, 1);
    expect(response.error).toBeUndefined();

    const tools = response.result?.tools ?? [];
    const expected: Record<
      string,
      { readOnlyHint: boolean; destructiveHint: boolean }
    > = {
      add_to_draft: { readOnlyHint: false, destructiveHint: false },
      view_draft: { readOnlyHint: true, destructiveHint: false },
      clear_draft: { readOnlyHint: false, destructiveHint: true },
      // Submitting saves an order and clears the draft; in step 16 it asks
      // for confirmation like the other irreversible actions.
      submit_draft: { readOnlyHint: false, destructiveHint: true },
    };

    for (const [name, hints] of Object.entries(expected)) {
      const tool = tools.find((candidate) => candidate.name === name);
      expect(tool, `tools/list is missing ${name}`).toBeDefined();
      expect(tool?.annotations?.readOnlyHint, name).toBe(hints.readOnlyHint);
      expect(tool?.annotations?.destructiveHint, name).toBe(
        hints.destructiveHint,
      );
    }

    const submit = tools.find((candidate) => candidate.name === "submit_draft");
    expect(submit?.annotations?.idempotentHint).toBe(true);
  });
});

describe("Durable Object naming", () => {
  it("never shares an object between two companies with the same user ID", async () => {
    const userId = "same-user-id";
    const companyA: Tenant = {
      userId,
      orgId: "org-alpha",
      role: "admin",
      tier: "shared",
    };
    const companyB: Tenant = {
      userId,
      orgId: "org-beta",
      role: "admin",
      tier: "shared",
    };

    expect(tenantObjectName(companyA)).toBe(
      `org:org-alpha:user:${userId}`,
    );
    expect(tenantObjectName(companyA)).not.toBe(tenantObjectName(companyB));

    const idA = env.USER_STATE.idFromName(tenantObjectName(companyA));
    const idB = env.USER_STATE.idFromName(tenantObjectName(companyB));
    expect(idA.equals(idB)).toBe(false);

    const handlerA = mcpFetch(companyA);
    const handlerB = mcpFetch(companyB);

    const addedA = await callTool(
      handlerA,
      "add_to_draft",
      {
        customer_email: "buyer@alpha.example",
        items: [{ product_name: "Alpha Widget", quantity: 1 }],
      },
      1,
    );
    expect(addedA.result?.isError, toolText(addedA)).not.toBe(true);

    // Company B's user has the same user ID but its own object: no draft.
    const viewB = await callTool(handlerB, "view_draft", {}, 1);
    expect(viewB.result?.structuredContent).toEqual({ draft: null });

    const addedB = await callTool(
      handlerB,
      "add_to_draft",
      {
        customer_email: "buyer@beta.example",
        items: [{ product_name: "Beta Widget", quantity: 4 }],
      },
      2,
    );
    expect(addedB.result?.isError, toolText(addedB)).not.toBe(true);

    // Each company still sees only its own draft.
    const viewA = await callTool(handlerA, "view_draft", {}, 2);
    expect(draftOf(viewA).customer_email).toBe("buyer@alpha.example");
    expect(draftOf(viewA).items).toEqual([
      { product_name: "Alpha Widget", quantity: 1 },
    ]);

    const viewBAgain = await callTool(handlerB, "view_draft", {}, 3);
    expect(draftOf(viewBAgain).customer_email).toBe("buyer@beta.example");
    expect(draftOf(viewBAgain).items).toEqual([
      { product_name: "Beta Widget", quantity: 4 },
    ]);
  });
});

describe("per-user write rate limit", () => {
  it("lets exactly 20 simultaneous write calls through and returns a recoverable error for the rest", async () => {
    const tenant = makeTenant("rate-limit");
    const handler = mcpFetch(tenant);

    // Truly simultaneous: all 25 calls are in flight at once. Only a strongly
    // consistent per-user counter can let exactly 20 through.
    const responses = await Promise.all(
      Array.from({ length: 25 }, (_, index) =>
        callTool(
          handler,
          "add_to_draft",
          { items: [{ product_name: "Rice 25kg", quantity: 1 }] },
          index + 1,
        ),
      ),
    );

    const allowed = responses.filter(
      (response) => response.result?.isError !== true,
    );
    const refused = responses.filter(
      (response) => response.result?.isError === true,
    );
    expect(allowed).toHaveLength(20);
    expect(refused).toHaveLength(5);

    for (const response of refused) {
      const text = toolText(response);
      expect(text).toContain("Rate limit reached");
      expect(text).toContain("at most 20 write calls per user per minute");
      expect(text).toMatch(/Try again in \d+ second\(s\)/);
      expect(text).toContain("Retrying sooner will fail again");
    }

    // Read tools still work, and exactly the 20 allowed writes took effect.
    const viewed = await callTool(handler, "view_draft", {}, 100);
    expect(viewed.result?.isError).not.toBe(true);
    expect(draftOf(viewed).total_units).toBe(20);

    // The limit covers every write tool, not just add_to_draft, and is
    // checked before the tool does any work.
    const clear = await callTool(handler, "clear_draft", {}, 101);
    expect(clear.result?.isError).toBe(true);
    expect(toolText(clear)).toContain("Rate limit reached");

    const settings = await callTool(
      handler,
      "update_company_settings",
      { currency: "USD" },
      102,
    );
    expect(settings.result?.isError).toBe(true);
    expect(toolText(settings)).toContain("Rate limit reached");

    // The limit is per user: another user is not blocked by this one.
    const other = mcpFetch(makeTenant("rate-limit-other"));
    const otherAdded = await callTool(
      other,
      "add_to_draft",
      { items: [{ product_name: "Rice 25kg", quantity: 1 }] },
      1,
    );
    expect(otherAdded.result?.isError, toolText(otherAdded)).not.toBe(true);
  });
});

describe("draft clean-up alarm", () => {
  it("keeps a fresh draft when the alarm fires and clears one untouched for 24 hours", async () => {
    const tenant = makeTenant("alarm");
    const stub = userStateFor(tenant);

    const added = await stub.addToDraft({
      customer_email: "orders@karachi-foods.example",
      items: [{ product_name: "Rice 25kg", quantity: 1 }],
    });
    expect(added.ok).toBe(true);
    const draft = await stub.viewDraft();
    expect(draft).not.toBeNull();

    // Set long enough ago that it is stale: the alarm handler compares the
    // stored updated_at against the 24-hour limit.
    const stored = draft as Draft;
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.put(DRAFT_KEY, {
        ...stored,
        updated_at: Date.now() - DRAFT_TTL_MS - 60_000,
      });
    });

    const ran = await runDurableObjectAlarm(stub);
    expect(ran).toBe(true);
    expect(await stub.viewDraft()).toBeNull();
  });

  it("reschedules the alarm instead of clearing a draft that is still fresh", async () => {
    const tenant = makeTenant("alarm-fresh");
    const stub = userStateFor(tenant);

    const added = await stub.addToDraft({
      items: [{ product_name: "Cooking Oil 5L", quantity: 2 }],
    });
    expect(added.ok).toBe(true);

    const ran = await runDurableObjectAlarm(stub);
    expect(ran).toBe(true);
    expect(await stub.viewDraft()).not.toBeNull();

    // The handler scheduled the next alarm for the draft's expiry.
    const ranAgain = await runDurableObjectAlarm(stub);
    expect(ranAgain).toBe(true);
    expect(await stub.viewDraft()).not.toBeNull();
  });

  it("removes the alarm when the draft is cleared", async () => {
    const tenant = makeTenant("alarm-cleared");
    const stub = userStateFor(tenant);

    await stub.addToDraft({
      items: [{ product_name: "Rice 25kg", quantity: 1 }],
    });
    expect(await stub.clearDraft()).toBe(true);

    expect(await runDurableObjectAlarm(stub)).toBe(false);
  });
});
