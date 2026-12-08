import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

const greetInput = z.object({
  name: z.string().min(1).max(100).describe("The name of the person to greet."),
});

const greetOutput = z.object({
  greeting: z.string().describe("The friendly greeting to show the user."),
});

const getTimeInput = z.object({
  timezone: z
    .string()
    .min(1)
    .max(64)
    .optional()
    .describe(
      'IANA time zone name, such as "Asia/Karachi" or "America/New_York". Leave it out to use UTC.',
    ),
});

const getTimeOutput = z.object({
  timezone: z.string().describe("The IANA time zone used for the result."),
  iso: z.string().describe("The current time in UTC, as an ISO 8601 string."),
  localTime: z
    .string()
    .describe("The current time formatted in the chosen zone."),
});

/**
 * Builds a fresh MCP server for one request.
 *
 * createMcpHandler calls this for every request, so the tools registered here
 * (and anything they capture) live only as long as that request.
 */
export function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-01",
    version: "1.0.0",
  });

  registerTools(server);

  return server;
}

/**
 * Registers the server's tools.
 */
function registerTools(server: McpServer): void {
  server.registerTool(
    "greet",
    {
      title: "Greet",
      description:
        "Return a friendly greeting for a person. Use this when the user asks you to greet someone by name.",
      inputSchema: greetInput,
      outputSchema: greetOutput,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ name }) => {
      const greeting = `Hello, ${name}! It's great to meet you.`;

      return {
        content: [{ type: "text", text: greeting }],
        structuredContent: { greeting },
      };
    },
  );

  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        'Return the current date and time. Use this when the user asks what time or date it is, optionally in a specific IANA time zone such as "Asia/Karachi". Without a time zone it returns UTC.',
      inputSchema: getTimeInput,
      outputSchema: getTimeOutput,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ timezone }) => {
      const zone = timezone ?? "UTC";
      const now = new Date();

      let localTime: string;
      try {
        localTime = new Intl.DateTimeFormat("en-US", {
          timeZone: zone,
          dateStyle: "full",
          timeStyle: "long",
        }).format(now);
      } catch {
        // Intl throws for an unknown time zone, so turn that into a tool error
        // the model can read and correct instead of an internal exception.
        return {
          content: [
            {
              type: "text",
              text: `I don't recognize the time zone "${zone}". Please use an IANA name such as "Asia/Karachi" or "America/New_York".`,
            },
          ],
          isError: true,
        };
      }

      return {
        content: [{ type: "text", text: `It is ${localTime} in ${zone}.` }],
        structuredContent: {
          timezone: zone,
          iso: now.toISOString(),
          localTime,
        },
      };
    },
  );
}
