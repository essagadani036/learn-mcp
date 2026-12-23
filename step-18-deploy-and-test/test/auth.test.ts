import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import authMigrationSql from "../migrations/0001_auth.sql?raw";
import worker from "../src/index";
import { baseUrl, createAuth, mcpResource } from "../src/auth";
import { fetchClientMetadataResource } from "../src/cimd-fetch";

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

beforeAll(async () => {
  const { results } = await env.AUTH_DB.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'user'",
  ).all();
  if (results.length === 0) {
    await env.AUTH_DB.exec(authMigrationSql);
  }
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function mcpRequest(accessToken?: string): Request {
  return new Request("http://localhost:8787/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(accessToken === undefined
        ? {}
        : { authorization: `Bearer ${accessToken}` }),
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": "tools/list",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
}

async function signAccessToken(
  overrides: Record<string, unknown> = {},
): Promise<string> {
  const auth = createAuth();
  const { token } = await auth.api.signJWT({
    body: {
      payload: {
        sub: "auth-check-user",
        azp: "auth-check-client",
        scope: "mcp:read",
        // Access tokens from the OAuth provider are issued by Better Auth's
        // base URL (BETTER_AUTH_URL + /api/auth).
        iss: `${baseUrl()}/api/auth`,
        ...overrides,
      },
    },
  });
  return token;
}

describe("MCP endpoint protection", () => {
  it("answers a request without a token with a 401 challenge", async () => {
    const response = await worker.fetch(mcpRequest(), env, ctx);

    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain(
      "resource_metadata",
    );
  });

  it("refuses a token issued for another audience", async () => {
    const token = await signAccessToken({
      aud: "https://billing.example/mcp",
    });
    const response = await worker.fetch(mcpRequest(token), env, ctx);

    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain(
      "invalid_token",
    );
  });

  it("refuses a token from another issuer", async () => {
    const token = await signAccessToken({
      aud: mcpResource(),
      iss: "https://other-auth.example",
    });
    const response = await worker.fetch(mcpRequest(token), env, ctx);

    expect(response.status).toBe(401);
  });

  it("refuses an expired token", async () => {
    const now = Math.floor(Date.now() / 1000);
    const token = await signAccessToken({
      aud: mcpResource(),
      iat: now - 600,
      exp: now - 60,
    });
    const response = await worker.fetch(mcpRequest(token), env, ctx);

    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain("invalid_token");
  });

  it("accepts a token issued for this server and reaches the tenant check", async () => {
    const token = await signAccessToken({ aud: mcpResource() });
    const response = await worker.fetch(mcpRequest(token), env, ctx);
    const text = await response.text();

    // The token passed signature, issuer, audience and expiry checks; the
    // handler then refuses because this test user has no company membership.
    expect(
      response.status,
      `${response.headers.get("www-authenticate")} ${text}`,
    ).toBe(403);
    expect(text).toContain("no company membership");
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
