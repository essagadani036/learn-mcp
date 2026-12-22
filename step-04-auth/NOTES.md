Live URL: run `npm run deploy`, then put the printed `/mcp` URL here.

> Note: this step's D1 database (`learn-mcp-step-04-auth`) was exported to `C:\Users\Iqrar Ahmed\Desktop\learn-mcp-d1-exports\step-04-auth.sql` and deleted on December 22, 2026 to free a D1 slot for step 15. The Worker's sign-in will not work until the database is restored or recreated.

# Step 04 notes: Auth with Better Auth and D1

This Worker is the step 3 notes server, now behind sign-in. Better Auth is the OAuth authorization server that Claude and ChatGPT talk to when a user adds the connector, and Cloudflare D1 stores its users, sessions, OAuth clients and consents. Every signed-in user belongs to a company (a tenant) with a role, and every note key starts with that company and user.

## What is where

| File | Job |
| --- | --- |
| `src/auth.ts` | Creates the Better Auth instance for each request: D1 database, plugins (`jwt`, `organization`, `mcp`, `cimd`), and the hooks that give a new user a personal company and remember it on the session. |
| `src/index.ts` | Routes: `/api/auth/*` and `/.well-known/*` to Better Auth, `/login` and `/consent` pages, and `/mcp` behind `requireMcpAuth`. |
| `src/tenant.ts` | Turns verified token claims into `{ userId, orgId, role }`, and builds the per-user note key prefix. |
| `src/mcp.ts` | Builds the MCP request handler for one tenant (created per request). |
| `src/server.ts` | The tools, resources and prompt, all scoped to the tenant. |
| `src/cimd-fetch.ts` | The CIMD fetch transport for Workers: HTTPS only, public hosts only, no redirects, 304 allowed. |
| `src/pages.ts` | The sign-in and consent pages the OAuth flow redirects the browser to. |
| `migrations/0001_auth.sql` | Better Auth's schema for D1 (generated, not hand-written). |

## The OAuth flow in one picture

1. A client calls `/mcp` without a token. `requireMcpAuth` answers **401** with a `WWW-Authenticate` header pointing at the protected-resource metadata.
2. The client reads `/.well-known/oauth-protected-resource/mcp`, which names the authorization server (this same Worker) and the resource.
3. The client reads `/.well-known/oauth-authorization-server`, registers (Client ID Metadata Document through `cimd()`, or Dynamic Client Registration where a client still uses it), and opens the authorize URL.
4. The authorize endpoint redirects the browser to `/login`. Signing in with the signed `oauth_query` continues the flow, then `/consent` asks the user to approve, and the client receives a code it exchanges for an access token.
5. The client sends that token on every `/mcp` call. `requireMcpAuth` checks signature, issuer, audience and expiry against the JWKS before any tool runs.

The Worker is both the authorization server and the resource server, which is why `mcp()` can be composed with `requireMcpAuth(auth, ...)` without a network call to a separate auth service.

## Where the tenant comes from

`resolveTenant` takes only the verified claims:

- `sub` is the user ID. Nothing else in the request can set it.
- The company is the token's namespaced org claim **only if** the user is still a member; otherwise it is the user's first membership. The personal company is created on first sign-in.
- The role is re-read from the `member` table on **every** request, so removing or demoting a user takes effect on the next call. It is never cached in the token.

No tool takes a company or user ID as an argument. The model controls tool arguments, so identity can only come from the token and the server's own lookup.

## Notes are per user and per company

KV keys look like `org:<orgId>:user:<userId>:note:<noteId>`. The prefix is built from the verified tenant, so a note ID from another user is not just hidden from `list_notes`; it cannot even be addressed, because the key is different. The resource at `note://{id}` uses the same prefix: a URI is an address, not a permission.

## Roles

Better Auth's organization plugin gives every user a membership with a role. `list_company_members` shows the check: it returns a clear 403-style error to a member, because hiding a tool from a tool list is not a permission. The role is checked in the handler on every call.

## Why the CIMD fetcher is our own

`@better-auth/cimd` asks the application for the network transport, because the security properties it needs (resolve a host once, reject special-use addresses, pin the address, refuse redirects) belong to the runtime. `@better-auth/cimd/node` provides one for Node, but not for Workers. `src/cimd-fetch.ts` implements what Workers can do: HTTPS only, a public-host check, and `redirect: "manual"` with 301/302/303/307/308 refused. 304 Not Modified passes through, because the plugin revalidates cached documents with `If-None-Match`.

## Generate the schema again

The schema SQL in `migrations/0001_auth.sql` comes from Better Auth itself, run against the local D1 in the Workers test runtime and then applied with Wrangler. To regenerate after changing the plugins, run Better Auth's migrations against a fresh local database and apply the result with:

```bash
npx wrangler d1 migrations apply learn-mcp-step-04-auth --local
npx wrangler d1 migrations apply learn-mcp-step-04-auth --remote
```

The `auth` CLI (`npx auth generate`) can also produce the schema, but it runs in Node, where `cloudflare:workers` is not available, so this step applies the migrations from the Workers runtime instead.

## Run, test, deploy

```bash
cd step-04-auth
npm install
npm run dev      # http://localhost:8787
npm test
npm run typecheck
```

The tests cover the step 2 and 3 tools, resources and prompt, plus tenant isolation (one user cannot read another's note), the admin tool refusing a member, the role being re-read after a demotion, and the CIMD fetcher refusing redirects and allowing 304.

Before deploying, set `BETTER_AUTH_URL` in `wrangler.jsonc` to the Worker's URL, and set the secret once:

```bash
npx wrangler secret put BETTER_AUTH_SECRET
npm run deploy
```

For local development, `.dev.vars` holds the same two values (copy `.dev.vars.example`). Never commit `.dev.vars`.

## Notes

- There is no email service in this step, so sign-up signs the user in immediately and there is no email verification.
- The login and consent pages are plain HTML served by the Worker. A real product would style them and add password reset.
- ChatGPT identifies itself with a Client ID Metadata Document at `https://chatgpt.com/oauth/client.json`. Test ChatGPT against the deployed URL: from `npm run dev`, that fetch can receive a bot-check page instead of the document.
- The KV namespace (`learn-mcp-step-04-notes`) and the D1 database (`learn-mcp-step-04-auth`) belong to this step alone, so earlier steps keep working while they are graded.

## Reflection

Add these three lines before submitting, in your own words:

- What I learned:
- What was hard, and how I got past it:
- What I will learn next on my own:
