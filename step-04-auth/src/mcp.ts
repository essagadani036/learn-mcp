import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";
import type { Tenant } from "./tenant";

export type McpRequestHandler = (
  request: Request,
  env: unknown,
  ctx: ExecutionContext,
) => Promise<Response>;

/**
 * Builds the MCP request handler for one tenant.
 *
 * It is created per request, so the tenant and the notify closure never leak
 * between requests. The deployed Worker wraps it in token verification
 * (requireMcpAuth); tests call it directly with a tenant they choose.
 */
export function mcpFetch(tenant: Tenant): McpRequestHandler {
  let handler: ReturnType<typeof createMcpHandler>;

  handler = createMcpHandler(
    () => createServer(tenant, () => handler.notify.resourcesChanged()),
    { route: "/mcp" },
  );

  return (request, env, ctx) => handler(request, env, ctx);
}
