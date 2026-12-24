import { env } from "cloudflare:workers";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { mcpFetch, type McpRequestHandler } from "../src/mcp";
import type { Tenant } from "../src/tenant";
import { WIDGET_URIS } from "../src/widgets";

// Step 19: the rules from ARCHITECTURE.md that only a running server can
// check. The textual rules live in scripts/check-architecture.sh; these read
// the tools/list a real client receives.

const MCP_URL = "http://example.com/mcp";
const PROTOCOL_VERSION = "2026-07-28";

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

const tenant: Tenant = {
  userId: "architecture-user",
  orgId: "architecture-org",
  role: "admin",
  tier: "shared",
};

const authInfo: AuthInfo = {
  token: "test-access-token",
  clientId: "vitest-client",
  scopes: ["mcp:read", "mcp:write", "mcp:admin"],
  resource: new URL(MCP_URL),
};

type Tool = {
  name: string;
  inputSchema?: unknown;
  _meta?: { ui?: { resourceUri?: string } };
};

async function listTools(handler: McpRequestHandler): Promise<Tool[]> {
  const request = new Request(MCP_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": PROTOCOL_VERSION,
      "Mcp-Method": "tools/list",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {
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

  const body = await response.text();
  const message = (
    response.headers.get("content-type")?.includes("application/json")
      ? JSON.parse(body)
      : body
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => JSON.parse(line.slice("data:".length).trim()))
          .find((entry: { id: number }) => entry.id === 1)
  ) as { result?: { tools?: Tool[] } };

  return message.result?.tools ?? [];
}

/** Every property name anywhere in a JSON Schema object. */
function propertyNames(schema: unknown, found: string[] = []): string[] {
  if (Array.isArray(schema)) {
    for (const item of schema) propertyNames(item, found);
  } else if (typeof schema === "object" && schema !== null) {
    for (const [key, value] of Object.entries(schema)) {
      if (key === "properties" && typeof value === "object" && value !== null) {
        found.push(...Object.keys(value));
      }
      propertyNames(value, found);
    }
  }
  return found;
}

describe("tool input schemas", () => {
  it("never take a company or user ID from the model", async () => {
    const tools = await listTools(mcpFetch(tenant, {}, { authInfo }));
    expect(tools.length).toBeGreaterThan(0);

    for (const tool of tools) {
      const names = propertyNames(tool.inputSchema);
      expect(
        names,
        `${tool.name} takes a tenant field; the tenant comes from the token`,
      ).not.toContain("orgId");
      expect(names, `${tool.name} takes a tenant field`).not.toContain(
        "userId",
      );
      expect(names, `${tool.name} takes a tenant field`).not.toContain("org_id");
      expect(names, `${tool.name} takes a tenant field`).not.toContain(
        "user_id",
      );
    }
  });

  it("points every widget at a resource the server serves", async () => {
    const tools = await listTools(mcpFetch(tenant, {}, { authInfo }));
    const known = new Set<string>(Object.values(WIDGET_URIS));

    for (const tool of tools) {
      const uri = tool._meta?.ui?.resourceUri;
      if (uri === undefined) continue;
      expect(known, `${tool.name} points at ${uri}`).toContain(uri);
    }
  });
});
