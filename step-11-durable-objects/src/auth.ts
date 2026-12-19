import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { env } from "cloudflare:workers";
import { fetchClientMetadataResource } from "./cimd-fetch";

// Better Auth is both the OAuth authorization server (the mcp() plugin) and
// the store of users, sessions, clients and consents (Cloudflare D1).
//
// It is built per request, not at module scope: the plugins seed rows in D1,
// and the Workers runtime forbids I/O while the module is loading.
//
// baseURL must be the origin users reach this Worker on. Locally that is
// http://localhost:8787; deployed, set BETTER_AUTH_URL in wrangler.jsonc to
// https://learn-mcp-step-04.<subdomain>.workers.dev.
export function baseUrl(): string {
  return env.BETTER_AUTH_URL ?? "http://localhost:8787";
}

// The protected resource identifier: the audience every access token is
// bound to, and the value requireMcpAuth checks.
export function mcpResource(): string {
  return `${baseUrl()}/mcp`;
}

export function createAuth() {
  const baseURL = baseUrl();

  return betterAuth({
    baseURL,
    secret: env.BETTER_AUTH_SECRET,
    // Wrangler binds D1 as an object Better Auth recognizes, so it picks the
    // SQLite dialect itself.
    database: env.AUTH_DB,
    trustedOrigins: [baseURL],
    emailAndPassword: {
      // The step has no email service, so sign-up signs the user in at once and
      // there is no verification email to send.
      enabled: true,
      requireEmailVerification: false,
    },
    // The sign-up form may send a company name. It is stored on the user row
    // by Better Auth and used once by the user.create hook below to name the
    // personal company; later sign-ups without it fall back to the user's name.
    user: {
      additionalFields: {
        companyName: {
          type: "string",
          required: false,
          input: true,
        },
      },
    },
    // The jwt plugin's /token route mints session JWTs, and those must never be
    // accepted as MCP access tokens.
    disabledPaths: ["/token"],
    plugins: [
      jwt({ disableSettingJwtHeader: true }),
      organization(),
      mcp({
        loginPage: "/login",
        consentPage: "/consent",
        resource: mcpResource(),
      }),
      cimd({
        fetchClientMetadataResource,
        metadataProfile: "mcp-2026-07-28",
      }),
    ],
    databaseHooks: {
      user: {
        create: {
          // First sign-in: give the user a personal company and make them its
          // admin. Later steps add invitations and dedicated company databases.
          after: async (user, ctx) => {
            if (!ctx) return;
            const adapter = ctx.context.adapter;
            const now = new Date();

            // The adapter generates IDs, so the member row must use the ID of
            // the organization it just created, not one we invented.
            const rawCompanyName = (user as Record<string, unknown>).companyName;
            const suggestedCompanyName =
              typeof rawCompanyName === "string" ? rawCompanyName.trim() : "";
            const organizationName =
              suggestedCompanyName.length > 0
                ? suggestedCompanyName.slice(0, 120)
                : `${user.name}'s company`;

            const organization = await adapter.create<{ id: string }>({
              model: "organization",
              data: {
                name: organizationName,
                slug: `personal-${user.id}`,
                createdAt: now,
              },
            });

            await adapter.create({
              model: "member",
              data: {
                organizationId: organization.id,
                userId: user.id,
                role: "admin",
                createdAt: now,
              },
            });
          },
        },
      },
      session: {
        create: {
          // Remember the user's company on the session, so the OAuth flow can
          // offer it when the connector asks for consent.
          before: async (session) => {
            const { results } = await env.AUTH_DB.prepare(
              'SELECT "organizationId" AS organizationId FROM member WHERE "userId" = ?1 ORDER BY "createdAt" ASC LIMIT 1',
            )
              .bind(session.userId)
              .all<{ organizationId: string }>();

            const organizationId = results?.[0]?.organizationId;
            if (organizationId === undefined) return;

            return {
              data: { ...session, activeOrganizationId: organizationId },
            };
          },
        },
      },
    },
  });
}

export type Auth = ReturnType<typeof createAuth>;
