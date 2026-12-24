import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { mcpFetch, type McpRequestHandler } from "../src/mcp";
import type { Tenant } from "../src/tenant";
import { WIDGET_URIS } from "../src/widgets";

const MCP_URL = "http://example.com/mcp";
const PROTOCOL_VERSION = "2026-07-28";
const RESOURCE_MIME_TYPE = "text/html;profile=mcp-app";

const demoCompany: Tenant = {
  userId: "test-user",
  orgId: "demo-company",
  role: "admin",
  tier: "shared",
};

const otherCompany: Tenant = {
  userId: "widget-user",
  orgId: "widget-other-company",
  role: "admin",
  tier: "shared",
};

// The deployed Worker passes its own ExecutionContext; the tests only need the
// two methods the MCP handler may call.
const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

type JsonRpcResponse = {
  jsonrpc: "2.0";
  id: number;
  result?: Record<string, unknown>;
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

function callTool(
  handler: McpRequestHandler,
  name: string,
  args: Record<string, unknown>,
  id: number,
): Promise<JsonRpcResponse> {
  return callMcp(handler, "tools/call", { name, arguments: args }, id, name);
}

type ToolResult = {
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

describe("MCP Apps widgets", () => {
  it("advertises the MCP Apps extension to hosts", async () => {
    const response = await callMcp(
      mcpFetch(demoCompany),
      "server/discover",
      {},
      1,
    );
    expect(response.error).toBeUndefined();

    const capabilities = response.result?.capabilities as
      | { extensions?: Record<string, unknown> }
      | undefined;
    expect(capabilities?.extensions).toHaveProperty(
      "io.modelcontextprotocol/ui",
    );
  });

  it("registers one ui:// resource per widget", async () => {
    const response = await callMcp(
      mcpFetch(demoCompany),
      "resources/list",
      {},
      1,
    );
    expect(response.error).toBeUndefined();

    const resources = (response.result?.resources ?? []) as Array<{
      uri: string;
      name?: string;
      mimeType?: string;
    }>;
    const widgetUris = Object.values(WIDGET_URIS);

    for (const uri of widgetUris) {
      expect(
        resources.some((resource) => resource.uri === uri),
        `resources/list is missing ${uri}`,
      ).toBe(true);
    }
    expect(resources.length).toBeGreaterThanOrEqual(widgetUris.length);
  });

  it("serves each widget as a self-contained HTML page", async () => {
    const handler = mcpFetch(demoCompany);
    const expectedMarkers: Record<string, string> = {
      [WIDGET_URIS.ordersTable]: "Load more orders",
      [WIDGET_URIS.salesChart]: "Revenue by month",
      [WIDGET_URIS.orderForm]: "Save order",
      [WIDGET_URIS.taskStatus]: "Sales report task",
      [WIDGET_URIS.dashboard]: "Sales dashboard",
    };

    let id = 1;
    for (const [uri, marker] of Object.entries(expectedMarkers)) {
      // resources/read mirrors params.uri in the Mcp-Name header.
      const response = await callMcp(
        handler,
        "resources/read",
        { uri },
        id++,
        uri,
      );
      expect(response.error, uri).toBeUndefined();

      const contents = (response.result?.contents ?? []) as Array<{
        uri: string;
        mimeType?: string;
        text?: string;
      }>;
      const content = contents[0];
      expect(content?.uri, uri).toBe(uri);
      expect(content?.mimeType, uri).toBe(RESOURCE_MIME_TYPE);

      const html = content?.text ?? "";
      expect(html, uri).toContain('id="root"');
      expect(html, uri).toContain("<script type=\"module\"");
      expect(html, uri).toContain("<style");
      expect(html, uri).toContain(marker);
      // The sandbox blocks external assets by default, so the bundle must
      // not point at any.
      expect(html, uri).not.toMatch(/<script\b[^>]*\bsrc=/i);
      expect(html, uri).not.toMatch(/<link\b[^>]*\bhref=/i);
    }
  });

  it("points the UI tools at their widget resources", async () => {
    const response = await callMcp(mcpFetch(demoCompany), "tools/list", {}, 1);
    expect(response.error).toBeUndefined();

    const tools = (response.result?.tools ?? []) as Array<{
      name: string;
      description?: string;
      inputSchema?: unknown;
      outputSchema?: unknown;
      _meta?: { ui?: { resourceUri?: string } };
    }>;
    const expected: Record<string, string> = {
      list_orders: WIDGET_URIS.ordersTable,
      get_sales_summary: WIDGET_URIS.salesChart,
      create_order: WIDGET_URIS.orderForm,
      open_order_form: WIDGET_URIS.orderForm,
      show_dashboard: WIDGET_URIS.dashboard,
    };

    for (const [name, uri] of Object.entries(expected)) {
      const tool = tools.find((candidate) => candidate.name === name);
      expect(tool, `tools/list is missing ${name}`).toBeDefined();
      expect(tool?._meta?.ui?.resourceUri, name).toBe(uri);
    }

    // The model still has the tool schemas it needs to choose between them.
    for (const name of Object.keys(expected)) {
      const tool = tools.find((candidate) => candidate.name === name);
      expect(tool?.description, name).toBeTruthy();
      expect(tool?.outputSchema, name).toBeDefined();
    }
  });

  it("returns a text summary and structured content behind the screen", async () => {
    const handler = mcpFetch(demoCompany);

    const opened = await callTool(handler, "open_order_form", {}, 1);
    expect(opened.error).toBeUndefined();
    const openResult = opened.result as ToolResult | undefined;
    expect(openResult?.isError).not.toBe(true);
    expect(openResult?.content?.[0]?.text).toContain("New order form is open");
    expect(openResult?.structuredContent).toEqual({ ready: true });

    if (!env.DATABASE_URL) return;

    const listed = await callTool(handler, "list_orders", { limit: 2 }, 2);
    const listResult = listed.result as ToolResult | undefined;
    expect(listResult?.isError).not.toBe(true);
    expect(listResult?.content?.[0]?.text).toBeTruthy();

    const orders = listResult?.structuredContent?.orders as
      | Array<{ order_id: string; total: string }>
      | undefined;
    expect(Array.isArray(orders)).toBe(true);
    expect((orders ?? []).length).toBeGreaterThan(0);
  });

  it("scopes widget tool calls to the signed-in company", async () => {
    if (!env.DATABASE_URL) return;
    const handler = mcpFetch(otherCompany);

    // The widget's tools never accept an org ID: a different company sees no
    // orders and cannot create one against another company's customer.
    const listed = await callTool(handler, "list_orders", { limit: 5 }, 1);
    const listResult = listed.result as ToolResult | undefined;
    expect(listResult?.isError).not.toBe(true);
    expect(listResult?.structuredContent?.orders).toEqual([]);

    const summary = await callTool(
      handler,
      "get_sales_summary",
      { group_by: "month" },
      2,
    );
    const summaryResult = summary.result as ToolResult | undefined;
    expect(summaryResult?.isError).not.toBe(true);
    expect(summaryResult?.structuredContent?.rows).toEqual([]);

    const created = await callTool(
      handler,
      "create_order",
      {
        customer_email: "orders@karachi-foods.example",
        items: [{ product_name: "Rice 25kg", quantity: 1 }],
      },
      3,
    );
    const createdResult = created.result as ToolResult | undefined;
    expect(createdResult?.isError).toBe(true);
    expect(createdResult?.content?.[0]?.text).toContain("No customer");
  });

  it("rejects a dashboard with no blocks or an unknown block", async () => {
    const handler = mcpFetch(demoCompany);

    // Input is validated before any block is filled, so these need no database.
    const empty = await callTool(handler, "show_dashboard", { blocks: [] }, 1);
    expect(
      empty.error !== undefined || (empty.result as ToolResult | undefined)?.isError === true,
    ).toBe(true);

    const unknown = await callTool(
      handler,
      "show_dashboard",
      { blocks: [{ type: "iframe", src: "https://example.com" }] },
      2,
    );
    expect(
      unknown.error !== undefined ||
        (unknown.result as ToolResult | undefined)?.isError === true,
    ).toBe(true);

    const badRange = await callTool(
      handler,
      "show_dashboard",
      { blocks: [{ type: "kpi", from: "2025-12-31", to: "2025-01-01" }] },
      3,
    );
    expect(
      badRange.error !== undefined ||
        (badRange.result as ToolResult | undefined)?.isError === true,
    ).toBe(true);
  });

  it("fills a dashboard's blocks with the signed-in company's data", async () => {
    if (!env.DATABASE_URL) return;
    const handler = mcpFetch(demoCompany);

    const response = await callTool(
      handler,
      "show_dashboard",
      {
        title: "Test dashboard",
        blocks: [
          { type: "kpi", from: "2025-01-01", to: "2025-12-31" },
          { type: "chart", group_by: "month", from: "2025-01-01", to: "2025-12-31" },
          { type: "table", source: "orders", limit: 3 },
        ],
      },
      1,
    );
    const result = response.result as ToolResult | undefined;
    expect(result?.isError).not.toBe(true);

    const dashboard = result?.structuredContent as
      | { title?: string; blocks?: Array<{ type: string; metrics?: unknown[] }> }
      | undefined;
    expect(dashboard?.title).toBe("Test dashboard");
    expect(dashboard?.blocks?.map((block) => block.type)).toEqual([
      "kpi",
      "chart",
      "table",
    ]);
    expect(dashboard?.blocks?.[0]?.metrics?.length).toBeGreaterThan(0);
  });

  it("never fills the dashboard from another company", async () => {
    if (!env.DATABASE_URL) return;
    const handler = mcpFetch(otherCompany);

    const response = await callTool(
      handler,
      "show_dashboard",
      {
        blocks: [
          { type: "kpi", from: "2025-01-01", to: "2025-12-31" },
          { type: "chart", group_by: "month", from: "2025-01-01", to: "2025-12-31" },
        ],
      },
      1,
    );
    const result = response.result as ToolResult | undefined;
    expect(result?.isError).not.toBe(true);

    const dashboard = result?.structuredContent as
      | {
          blocks?: Array<{
            type: string;
            metrics?: Array<{ label: string; value: string }>;
            rows?: unknown[];
          }>;
        }
      | undefined;
    const kpis = dashboard?.blocks?.[0]?.metrics ?? [];
    expect(kpis.find((metric) => metric.label === "Revenue")?.value).toBe("0.00");
    expect(dashboard?.blocks?.[1]?.rows).toEqual([]);
  });
});
