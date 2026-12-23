import { createMcpHandler } from "agents/mcp/server";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { auditResult, auditTenantFields, auditToolCall } from "./audit";
import { withSpan } from "./observability";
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
    const method = request.headers.get("Mcp-Method") ?? "unknown";
    const isToolCall = method === "tools/call";
    // The tool name travels in the standard Mcp-Name header; the body is not
    // read here, so nothing a caller sends can end up in the audit line.
    const toolName = request.headers.get("Mcp-Name") ?? "unknown";

    return withSpan(
      "mcp.request",
      { "mcp.method": method, "mcp.tool": isToolCall ? toolName : undefined },
      async (span) => {
        let response: Response;
        if (isToolCall) {
          response = await withSpan("mcp.tool_call", { "mcp.tool": toolName }, async () => {
            // Every tool call spends one token from the broad per-user limit;
            // the write tools then spend from the tighter write limit too.
            const limit = await checkRequestLimit(tenant);
            return limit.ok
              ? invoke(request, env, ctx)
              : rateLimited(limit.retryAfterMs, limit.message);
          });
        } else {
          response = await invoke(request, env, ctx);
        }

        span.setAttribute("http.response.status_code", response.status);

        if (isToolCall) {
          const result = await auditResult(response);
          span.setAttributes({
            "mcp.outcome": result.outcome,
            "mcp.error_type": result.errorType,
          });
          auditToolCall({
            type: "audit.tool_call",
            at: new Date(started).toISOString(),
            ...auditTenantFields(tenant),
            tool: toolName,
            method: "tools/call",
            status: response.status,
            outcome: result.outcome,
            errorType: result.errorType,
            durationMs: Date.now() - started,
          });
        }

        return response;
      },
    );
  };
}
