import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { fetchClientMetadataResource } from "../src/cimd-fetch";

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("MCP endpoint protection", () => {
  it("answers a request without a token with a 401 challenge", async () => {
    const response = await worker.fetch(
      new Request("http://localhost:8787/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": "2026-07-28",
          "Mcp-Method": "tools/list",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
      env,
      ctx,
    );

    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain(
      "resource_metadata",
    );
  });
});

describe("Client ID Metadata Document fetching", () => {
  it("refuses anything but HTTPS", async () => {
    await expect(
      fetchClientMetadataResource("http://chatgpt.com/oauth/client.json"),
    ).rejects.toThrow("HTTPS");
  });

  it("refuses private hosts", async () => {
    for (const url of [
      "https://localhost/client.json",
      "https://127.0.0.1/client.json",
      "https://10.0.0.5/client.json",
      "https://[::1]/client.json",
    ]) {
      await expect(fetchClientMetadataResource(url)).rejects.toThrow(
        "private host",
      );
    }
  });

  it.each([301, 302, 303, 307, 308])(
    "refuses a %i redirect instead of following it",
    async (status) => {
      const fetchSpy = vi.fn(
        async (_input: RequestInfo | URL, _init?: RequestInit) =>
          new Response(null, {
            status,
            headers: { location: "https://internal.example/metadata.json" },
          }),
      );
      vi.stubGlobal("fetch", fetchSpy);

      await expect(
        fetchClientMetadataResource("https://chatgpt.com/oauth/client.json"),
      ).rejects.toThrow(`Refusing to follow a ${status} redirect`);

      // Manual redirects: the platform fetch was never allowed to follow.
      expect(fetchSpy).toHaveBeenCalledOnce();
      const init = fetchSpy.mock.calls[0]?.[1] as RequestInit | undefined;
      expect(init?.redirect).toBe("manual");
    },
  );

  it("lets a 304 Not Modified through for cached revalidation", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 304 })),
    );

    const response = await fetchClientMetadataResource(
      "https://chatgpt.com/oauth/client.json",
      { headers: { "if-none-match": '"abc"' } },
    );
    expect(response.status).toBe(304);
  });

  it("returns a normal document response unchanged", async () => {
    const document = {
      client_id: "https://chatgpt.com/oauth/client.json",
      client_name: "ChatGPT",
      redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"],
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify(document), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      ),
    );

    const response = await fetchClientMetadataResource(
      "https://chatgpt.com/oauth/client.json",
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(document);
  });
});
