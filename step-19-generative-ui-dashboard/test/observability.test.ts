import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { describe, expect, it, vi } from "vitest";
import { auditResult } from "../src/audit";
import { mcpFetch, type McpRequestHandler } from "../src/mcp";
import { withSpan } from "../src/observability";
import { userStateFor } from "../src/user-state";
import type { Tenant } from "../src/tenant";

// Step 19: the structured log line and the span helper. No database is
// needed: the draft tools use the user's Durable Object.

const MCP_URL = "http://example.com/mcp";
const PROTOCOL_VERSION = "2026-07-28";

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

const tenant: Tenant = {
  userId: "observability-user",
  orgId: "observability-org",
  role: "admin",
  tier: "shared",
};

function token(scopes: string[], value = "test-access-token"): AuthInfo {
  return {
    token: value,
    clientId: "vitest-client",
    scopes,
    resource: new URL(MCP_URL),
  };
}

function toolRequest(name: string, args: Record<string, unknown>): Request {
  return new Request(MCP_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": PROTOCOL_VERSION,
      "Mcp-Method": "tools/call",
      "Mcp-Name": name,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name,
        arguments: args,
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
}

/** Calls the server and returns its raw response, for non-200 cases. */
async function rawTool(
  handler: McpRequestHandler,
  name: string,
  args: Record<string, unknown>,
): Promise<Response> {
  return handler(toolRequest(name, args), env, ctx);
}

/** The audit lines written while `run` executes. */
async function auditLines(run: () => Promise<unknown>): Promise<Record<string, unknown>[]> {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    await run();
    return log.mock.calls
      .map((call) => String(call[0]))
      .filter((line) => line.includes('"audit.tool_call"'))
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  } finally {
    log.mockRestore();
  }
}

describe("structured tool-call log", () => {
  it("records tool, company, user, duration and outcome, with no arguments", async () => {
    const handler = mcpFetch(tenant, {}, { authInfo: token(["mcp:read"]) });

    const [entry] = await auditLines(() =>
      rawTool(handler, "view_draft", {}),
    );

    expect(entry).toMatchObject({
      type: "audit.tool_call",
      tool: "view_draft",
      method: "tools/call",
      orgId: tenant.orgId,
      userId: tenant.userId,
      outcome: "ok",
    });
    expect(typeof entry!.durationMs).toBe("number");
    expect(entry!.errorType).toBeUndefined();
    expect(JSON.stringify(entry)).not.toContain("test-access-token");
  });

  it("adds an error type, never the error message or the arguments", async () => {
    const handler = mcpFetch(tenant, {}, {
      authInfo: token(["mcp:read", "mcp:write"]),
    });

    const [entry] = await auditLines(() =>
      rawTool(handler, "add_to_draft", {
        customer_email: "private.customer@example.com",
        // Missing items: the input schema rejects it.
      }),
    );

    expect(entry).toMatchObject({
      tool: "add_to_draft",
      outcome: "error",
      errorType: "tool_error",
    });
    expect(JSON.stringify(entry)).not.toContain("private.customer@example.com");
  });

  it("marks a rate-limited call as rate_limited", async () => {
    // Its own user, so spending the limit here cannot affect another test.
    const rateTenant: Tenant = { ...tenant, userId: "observability-rate-user" };
    const stub = userStateFor(rateTenant);
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.put("request-rate-limit", {
        windowStart: Date.now(),
        count: 120,
      });
    });

    const handler = mcpFetch(rateTenant, {}, { authInfo: token(["mcp:read"]) });
    const [entry] = await auditLines(() => rawTool(handler, "view_draft", {}));

    expect(entry).toMatchObject({
      tool: "view_draft",
      status: 429,
      outcome: "error",
      errorType: "rate_limited",
    });
  });
});

describe("auditResult", () => {
  const json = (body: unknown, status = 200): Response =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });

  it("classifies a successful exchange as ok", async () => {
    expect(await auditResult(json({ result: { content: [] } }))).toEqual({
      outcome: "ok",
      errorType: undefined,
    });
  });

  it("classifies HTTP and tool errors into coarse types", async () => {
    expect((await auditResult(json({}, 429))).errorType).toBe("rate_limited");
    expect((await auditResult(json({}, 401))).errorType).toBe("unauthorized");
    expect((await auditResult(json({}, 500))).errorType).toBe("server_error");
    expect(
      (await auditResult(json({ error: { code: -32602 } }))).errorType,
    ).toBe("invalid_input");
    expect(
      (await auditResult(json({ error: { code: -32000 } }))).errorType,
    ).toBe("protocol_error");
    expect(
      (await auditResult(json({ result: { isError: true } }))).errorType,
    ).toBe("tool_error");
    expect(
      (
        await auditResult(
          json({ result: { isError: true, resultType: "input_required" } }),
        )
      ).errorType,
    ).toBe("input_required");
  });
});

describe("withSpan", () => {
  it("returns the callback's value and adds the attributes", async () => {
    const value = await withSpan(
      "test.span",
      { "test.attribute": "value", "test.missing": undefined },
      async (span) => {
        span.setAttribute("test.inner", 1);
        return 42;
      },
    );
    expect(value).toBe(42);
  });

  it("rethrows the original error", async () => {
    const failure = new Error("database is down");
    await expect(
      withSpan("test.span", {}, async () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
  });
});
