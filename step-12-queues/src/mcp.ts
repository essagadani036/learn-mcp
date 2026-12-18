import { createMcpHandler } from "agents/mcp/server";
import { createServer, type ServerDeps } from "./server";
import type { Tenant } from "./tenant";

export type McpRequestHandler = (
  request: Request,
  env: unknown,
  ctx: ExecutionContext,
) => Promise<Response>;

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
): McpRequestHandler {
  const handler = createMcpHandler(() => createServer(tenant, deps), {
    route: "/mcp",
  });

  return (request, env, ctx) => handler(request, env, ctx);
}
