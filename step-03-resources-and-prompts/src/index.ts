import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// Built once when the Worker starts. It holds no request data: for every
// request it calls the factory, which returns a fresh McpServer.
//
// The factory closes over `handler`, so a tool that changes the notes can
// publish the change on the handler's subscriptions/listen bus. The closure
// runs only after `handler` has been assigned.
const handler = createMcpHandler(
  () => createServer(() => handler.notify.resourcesChanged()),
  { route: "/mcp" },
);

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
