import { env } from "cloudflare:workers";
import { Client } from "pg";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import authMigrationSql from "../../migrations/0001_auth.sql?raw";
import tenantsMigrationSql from "../../migrations/0002_tenants.sql?raw";
import userCompanyNameMigrationSql from "../../migrations/0003_user_company_name.sql?raw";
import { forTenant } from "../../src/db";
import { mcpFetch } from "../../src/mcp";
import {
  parseTenantEnvelope,
  resolveTenant,
  tenantEnvelope,
  tenantKey,
  tenantObjectName,
  type Tenant,
} from "../../src/tenant";

// The cross-tenant suite: act as one company and try to reach another.
// Every attempt must fail.

const base: Tenant = {
  userId: "user-a",
  orgId: "org-a",
  role: "admin",
  tier: "shared",
};

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

async function callMcp(
  handler: ReturnType<typeof mcpFetch>,
  method: string,
  params: Record<string, unknown>,
  id: number,
) {
  const request = new Request("http://example.com/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": method,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": {
            name: "vitest",
            version: "1.0.0",
          },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });

  const response = await handler(request, env, ctx);
  expect(response.status).toBe(200);

  const body = await response.text();
  if (response.headers.get("content-type")?.includes("application/json")) {
    return JSON.parse(body) as {
      result?: Record<string, unknown>;
    };
  }

  const reply = body
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => JSON.parse(line.slice("data:".length).trim()))
    .find((message: { id?: number }) => message.id === id);

  if (!reply) throw new Error(`No JSON-RPC response for id ${id} in: ${body}`);
  return reply;
}

async function seedMember(options: {
  userId: string;
  orgId: string;
  role: string;
}): Promise<void> {
  const now = new Date().toISOString();
  await env.AUTH_DB.batch([
    env.AUTH_DB.prepare(
      'INSERT OR IGNORE INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") VALUES (?1, ?1, ?2, 1, ?3, ?3)',
    ).bind(options.userId, `${options.userId}@example.com`, now),
    env.AUTH_DB.prepare(
      'INSERT OR IGNORE INTO organization (id, name, slug, "createdAt") VALUES (?1, ?1, ?1, ?2)',
    ).bind(options.orgId, now),
    env.AUTH_DB.prepare(
      'INSERT OR IGNORE INTO member (id, "organizationId", "userId", role, "createdAt") VALUES (?1, ?2, ?3, ?4, ?5)',
    ).bind(
      `m-${options.userId}-${options.orgId}`,
      options.orgId,
      options.userId,
      options.role,
      now,
    ),
  ]);
}

function withoutComments(sql: string): string {
  return sql
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n");
}

// D1's exec runs one statement per line, so multi-line statements are run one
// by one through prepare instead.
async function applySql(sql: string): Promise<void> {
  for (const statement of withoutComments(sql).split(";")) {
    const trimmed = statement.trim();
    if (trimmed.length > 0) {
      await env.AUTH_DB.prepare(trimmed).run();
    }
  }
}

beforeAll(async () => {
  const authTable = await env.AUTH_DB.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'user'",
  ).all();
  if (authTable.results.length === 0) {
    await applySql(authMigrationSql);
  }

  const userColumns = await env.AUTH_DB.prepare(
    'PRAGMA table_info("user")',
  ).all<{ name: string }>();
  if (!userColumns.results.some((column) => column.name === "companyName")) {
    await applySql(userCompanyNameMigrationSql);
  }

  const tenantsTable = await env.AUTH_DB.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'tenants'",
  ).all();
  if (tenantsTable.results.length === 0) {
    await applySql(tenantsMigrationSql);
  }
});

beforeEach(async () => {
  await env.AUTH_DB.batch([
    env.AUTH_DB.prepare("DELETE FROM member"),
    env.AUTH_DB.prepare("DELETE FROM organization"),
    env.AUTH_DB.prepare('DELETE FROM "user"'),
    env.AUTH_DB.prepare("DELETE FROM tenants"),
  ]);
});

describe("tenant-scoped names", () => {
  it("starts every key with the company, so two companies never share one", () => {
    expect(tenantKey(base, "settings")).toBe("org:org-a:settings");
    expect(tenantKey(base, "settings")).not.toBe(
      tenantKey({ ...base, orgId: "org-b" }, "settings"),
    );
  });

  it("names a Durable Object per company and user", () => {
    expect(tenantObjectName(base, "draft")).toBe(
      "org:org-a:user:user-a:draft",
    );
  });

  it("round-trips the tenant envelope and rejects malformed ones", () => {
    const envelope = tenantEnvelope(base, "req-1");
    expect(envelope).toEqual({
      orgId: "org-a",
      userId: "user-a",
      requestId: "req-1",
    });
    expect(parseTenantEnvelope(envelope)).toEqual(envelope);
    expect(parseTenantEnvelope({ orgId: "org-a" })).toBeNull();
    expect(parseTenantEnvelope(null)).toBeNull();
  });
});

describe("no tool accepts a company or user ID", () => {
  it("every tool input schema is free of org and user fields", async () => {
    const response = await callMcp(mcpFetch(base), "tools/list", {}, 1);
    const tools = (response.result?.tools ?? []) as Array<{
      name: string;
      inputSchema?: { properties?: Record<string, unknown> };
    }>;

    expect(tools.length).toBeGreaterThan(0);
    for (const tool of tools) {
      const properties = Object.keys(tool.inputSchema?.properties ?? {});
      for (const forbidden of ["org_id", "orgId", "user_id", "userId"]) {
        expect(properties, `${tool.name} accepts ${forbidden}`).not.toContain(
          forbidden,
        );
      }
    }
  });
});

describe("the tenant context", () => {
  it("reads the isolation tier from the tenants registry", async () => {
    await seedMember({ orgId: "org-ent", userId: "user-ent", role: "admin" });
    await seedMember({
      orgId: "org-shared",
      userId: "user-shared",
      role: "admin",
    });
    await env.AUTH_DB.prepare(
      "INSERT INTO tenants (org_id, tier, database_name) VALUES (?1, ?2, ?3)",
    )
      .bind("org-ent", "dedicated", "learn_mcp_enterprise")
      .run();

    expect((await resolveTenant({ sub: "user-ent" }))?.tier).toBe("dedicated");
    expect((await resolveTenant({ sub: "user-shared" }))?.tier).toBe("shared");
  });

  it("ignores a token that names a company the user does not belong to", async () => {
    await seedMember({ orgId: "org-a", userId: "user-a", role: "member" });

    const tenant = await resolveTenant({
      sub: "user-a",
      "https://learn-mcp.panaversity.org/org": "org-other",
    });
    expect(tenant?.orgId).toBe("org-a");
  });

  it("loses access on the next call after the membership is removed", async () => {
    await seedMember({ orgId: "org-a", userId: "user-a", role: "admin" });
    expect(await resolveTenant({ sub: "user-a" })).not.toBeNull();

    await env.AUTH_DB.prepare('DELETE FROM member WHERE "userId" = ?1')
      .bind("user-a")
      .run();

    expect(await resolveTenant({ sub: "user-a" })).toBeNull();
  });
});

// A dedicated-tier call needs both the owner connection (for seeding in the
// tests) and the enterprise Hyperdrive binding (what the server actually uses).
// A deployment that omits the binding skips these tests.
const hasEnterprise = Boolean(
  env.ENTERPRISE_DATABASE_URL &&
    (env as Env & { HYPERDRIVE_ENTERPRISE?: Hyperdrive }).HYPERDRIVE_ENTERPRISE,
);

describe.skipIf(!hasEnterprise)("a dedicated-tier company", () => {
  it("is routed to its own database, not the shared one", async () => {
    const enterpriseOrg = "enterprise-company";

    // Prepare the enterprise database as its owner.
    const owner = new Client({
      connectionString: env.ENTERPRISE_DATABASE_URL,
    });
    owner.on("error", (error) =>
      console.error("Enterprise connection error:", error),
    );
    await owner.connect();
    try {
      await owner.query("begin");
      await owner.query("set local search_path to public");
      await owner.query("select seed_company($1)", [enterpriseOrg]);
      await owner.query(
        `insert into company_settings (org_id, currency)
         values ($1, 'USD')
         on conflict (org_id) do update set currency = 'USD'`,
        [enterpriseOrg],
      );
      await owner.query("commit");
    } finally {
      await owner.end();
    }

    const enterpriseTenant: Tenant = {
      userId: "enterprise-user",
      orgId: enterpriseOrg,
      role: "admin",
      tier: "dedicated",
    };

    const enterpriseRows = await forTenant(enterpriseTenant, async (client) => {
      const result = await client.query(
        "select currency from company_settings where org_id = $1",
        [enterpriseOrg],
      );
      return result.rows;
    });
    expect(enterpriseRows[0]?.currency).toBe("USD");

    // The shared database never sees the enterprise company's rows.
    const sharedRows = await forTenant(
      { ...enterpriseTenant, tier: "shared" },
      async (client) => {
        const result = await client.query(
          "select currency from company_settings where org_id = $1",
          [enterpriseOrg],
        );
        return result.rows;
      },
    );
    expect(sharedRows).toEqual([]);
  });
});
