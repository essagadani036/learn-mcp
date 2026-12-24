import { requireMcpAuth } from "@better-auth/mcp";
import {
  getOAuthProtectedResourceMetadataUrl,
  type AuthInfo,
} from "@modelcontextprotocol/server";
import { createAuth, mcpResource } from "./auth";
import { handleQueueBatch } from "./import-service";
import { handleAcceptInvitation } from "./invitations";
import { mcpFetch } from "./mcp";
import { consentPage, loginPage } from "./pages";
import { ALL_SCOPES } from "./security";
import { resolveTenant } from "./tenant";

// The Worker has four kinds of route:
//   /api/auth/*   Better Auth's own endpoints (sign-in, OAuth, consent)
//   /.well-known/*  the discovery documents MCP clients read after a 401
//   /login, /consent  the two pages the OAuth flow hands to the browser
//   /mcp          the MCP server, behind a verified access token

const AUTH_PATH = "/api/auth";

function isAuthRoute(pathname: string): boolean {
  return (
    pathname === AUTH_PATH ||
    pathname.startsWith(`${AUTH_PATH}/`) ||
    pathname.startsWith("/.well-known/")
  );
}

/**
 * What the MCP SDK knows about the caller's token.
 *
 * The token was already verified by requireMcpAuth (signature, issuer,
 * audience and expiry); this only carries its facts into the handler so that
 * per-tool scope checks can read them. The token itself is never logged.
 */
function authInfoFromClaims(
  request: Request,
  claims: Record<string, unknown>,
  tenant: { orgId: string; userId: string },
): AuthInfo {
  const rawScope = typeof claims.scope === "string" ? claims.scope : "";
  const authorization = request.headers.get("authorization") ?? "";
  const resource = new URL(mcpResource());

  return {
    token: authorization.replace(/^Bearer\s+/i, ""),
    clientId:
      typeof claims.azp === "string"
        ? claims.azp
        : typeof claims.client_id === "string"
          ? claims.client_id
          : "unknown-client",
    scopes: rawScope.split(" ").filter((scope) => scope.length > 0),
    ...(typeof claims.exp === "number" && { expiresAt: claims.exp }),
    resource,
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resource),
    // The tenant, for code that needs to log or bind by company and user
    // without trusting tool arguments.
    extra: { orgId: tenant.orgId, userId: tenant.userId },
  };
}

export default {
  async fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<Response> {
    const url = new URL(request.url);

    // Built per request: the Workers runtime forbids the plugins' D1 I/O at
    // module scope, and each request gets its own instance anyway.
    const auth = createAuth();

    if (isAuthRoute(url.pathname)) {
      return auth.handler(request);
    }

    if (url.pathname === "/login") return loginPage(request);
    if (url.pathname === "/consent") return consentPage(request);
    if (url.pathname === "/accept-invitation") {
      return handleAcceptInvitation(request, auth);
    }

    if (url.pathname === "/mcp") {
      // requireMcpAuth verifies the bearer token (signature, issuer, audience
      // and expiry) and answers a missing or bad one with the 401 and
      // WWW-Authenticate header that starts the OAuth flow in the client.
      // No token is ever forwarded to another service: the server uses its
      // own credentials for anything downstream.
      return requireMcpAuth(
        auth,
        async (mcpRequest, claims) => {
          const tokenClaims = claims as Record<string, unknown>;
          const tenant = await resolveTenant(tokenClaims);

          if (tenant === null) {
            return new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                id: null,
                error: {
                  code: -32001,
                  message:
                    "Signed in, but this account has no company membership. Sign in again, or ask a company admin to add you.",
                },
              }),
              {
                status: 403,
                headers: { "content-type": "application/json" },
              },
            );
          }

          // One handler per request, so the tenant never leaks between
          // requests. The auth info lets each tool check its scope.
          return mcpFetch(
            tenant,
            { auth },
            {
              authInfo: authInfoFromClaims(
                mcpRequest,
                tokenClaims,
                tenant,
              ),
            },
          )(mcpRequest, env, ctx);
        },
        { resource: mcpResource(), challengeScopes: ALL_SCOPES },
      )(request);
    }

    return new Response("Not found", { status: 404 });
  },

  // Queue consumers run outside any request, so each message carries its own
  // tenant envelope. The import handlers re-check the company and the user's
  // membership before writing any order, and the event handlers re-check the
  // envelope before delivering an event (see handleQueueBatch).
  async queue(
    batch: MessageBatch<unknown>,
    _env: Env,
    _ctx: ExecutionContext,
  ): Promise<void> {
    await handleQueueBatch(batch);
  },
} satisfies ExportedHandler<Env>;

// The Durable Object class must be exported from the Worker's main module, or
// Wrangler cannot bind it (USER_STATE in wrangler.jsonc).
export { UserState } from "./user-state";

// The Workflow class must be exported from the Worker's main module too, so
// Wrangler can bind it as SALES_REPORT_WORKFLOW (wrangler.jsonc).
export { SalesReportWorkflow } from "./report-workflow";
