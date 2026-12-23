import { createMcpHandler } from "agents/mcp/server";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { auditOutcome, auditTenantFields, auditToolCall } from "./audit";
import { checkRequestLimit } from "./rate-limit";
import { createServer, type ServerDeps } from "./server";
import type { Tenant } from "./tenant";

export type McpRequestHandler = (
  request: Request,
  env: unknown,
  ctx: ExecutionContext,
) => Promise<Response>;

export type McpFetchOptions = {
  /**
   * The verified token's data, passed into the MCP handler. Per-tool scope
   * checks (requireScopes) only run when this is present, so the deployed
   * Worker always passes it. Tests may leave it out to call a tool as a tenant
   * directly.
   */
  authInfo?: AuthInfo;
};

function rateLimited(retryAfterMs: number, message: string): Response {
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32000, message },
    }),
    {
      status: 429,
      headers: {
        "content-type": "application/json",
        "retry-after": String(Math.max(1, Math.ceil(retryAfterMs / 1000))),
      },
    },
  );
}

/**
 * Builds the MCP request handler for one tenant.
 *
 * It is created per request, so the tenant never leaks between requests. The
 * deployed Worker wraps it in token verification (requireMcpAuth); tests call
 * it directly with a tenant they choose.
 */
export function mcpFetch(
  tenant: Tenant,
  deps: ServerDeps = {},
  options: McpFetchOptions = {},
): McpRequestHandler {
  const handler = createMcpHandler(() => createServer(tenant, deps), {
    route: "/mcp",
  });

  const invoke = (request: Request, env: unknown, ctx: ExecutionContext) =>
    options.authInfo === undefined
      ? handler(request, env, ctx)
      : handler.fetch(request, { authInfo: options.authInfo });

  return async (request, env, ctx) => {
    const started = Date.now();
    const isToolCall = request.headers.get("Mcp-Method") === "tools/call";

    let response: Response;
    if (isToolCall) {
      // Every tool call spends one token from the broad per-user limit; the
      // write tools then spend from the tighter write limit too.
      const limit = await checkRequestLimit(tenant);
      response = limit.ok
        ? await invoke(request, env, ctx)
        : rateLimited(limit.retryAfterMs, limit.message);
    } else {
      response = await invoke(request, env, ctx);
    }

    // The tool name travels in the standard Mcp-Name header; the body is not
    // read here, so nothing a caller sends can end up in the audit line.
    if (isToolCall) {
      auditToolCall({
        type: "audit.tool_call",
        at: new Date(started).toISOString(),
        ...auditTenantFields(tenant),
        tool: request.headers.get("Mcp-Name") ?? "unknown",
        method: "tools/call",
        status: response.status,
        outcome: await auditOutcome(response),
        durationMs: Date.now() - started,
      });
    }

    return response;
  };
}
