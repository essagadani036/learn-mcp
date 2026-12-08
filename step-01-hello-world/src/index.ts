import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// Built once when the Worker starts. It holds no request data: for every
// request it calls createServer(), which returns a fresh McpServer.
const handler = createMcpHandler(createServer, { route: "/mcp" });

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
