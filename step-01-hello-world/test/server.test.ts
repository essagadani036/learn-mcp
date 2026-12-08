import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const MCP_URL = "http://example.com/mcp";
const PROTOCOL_VERSION = "2026-07-28";

type JsonRpcResponse = {
  jsonrpc: "2.0";
  id: number;
  result?: {
    content?: Array<{ type: string; text?: string }>;
    structuredContent?: { greeting?: string };
    isError?: boolean;
  };
  error?: { code: number; message: string };
};

/**
 * Sends one modern (2026-07-28) tools/call request for greet through the
 * Worker's own fetch handler, the way a remote MCP client would.
 */
async function callGreet(name: string, id: number): Promise<JsonRpcResponse> {
  const response = await exports.default.fetch(MCP_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": PROTOCOL_VERSION,
      "Mcp-Method": "tools/call",
      "Mcp-Name": "greet",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name: "greet",
        arguments: { name },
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

  expect(response.status).toBe(200);

  if (response.headers.get("content-type")?.includes("application/json")) {
    return (await response.json()) as JsonRpcResponse;
  }

  // The handler may answer with an SSE stream; the final event carries the
  // response with our id.
  const body = await response.text();
  const messages = body
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map(
      (line) =>
        JSON.parse(line.slice("data:".length).trim()) as JsonRpcResponse,
    );

  const reply = messages.find((message) => message.id === id);
  if (!reply) {
    throw new Error(`No JSON-RPC response for id ${id} in: ${body}`);
  }

  return reply;
}

describe("greet", () => {
  it("gives each of 20 concurrent callers their own name", async () => {
    const names = Array.from(
      { length: 20 },
      (_, index) => `person-${String(index).padStart(2, "0")}`,
    );

    const responses = await Promise.all(
      names.map((name, index) => callGreet(name, index + 1)),
    );

    const greetings = responses.map((response, index) => {
      expect(response.error).toBeUndefined();
      expect(response.result?.isError).not.toBe(true);

      const greeting = response.result?.structuredContent?.greeting;
      expect(greeting).toBeTypeOf("string");
      expect(greeting).toContain(names[index]);

      for (const other of names) {
        if (other !== names[index]) {
          expect(greeting).not.toContain(other);
        }
      }

      return greeting;
    });

    expect(new Set(greetings).size).toBe(names.length);
  });
});
