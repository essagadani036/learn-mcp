import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import m001 from "../db/migrations/001_staging_flat_sales.sql?raw";
import m002 from "../db/migrations/002_normalize_1nf.sql?raw";
import m003 from "../db/migrations/003_normalize_2nf.sql?raw";
import m004 from "../db/migrations/004_normalize_3nf.sql?raw";
import m005 from "../db/migrations/005_seed_company.sql?raw";
import authMigrationSql from "../migrations/0001_auth.sql?raw";
import { mcpFetch, type McpRequestHandler } from "../src/mcp";
import {
  BUSINESS_QUESTIONS,
  BUSINESS_QUESTION_NAMES,
  DESIGN_COMPARISONS,
  DESIGN_COMPARISON_NAMES,
} from "../src/sales";
import { resolveTenant, type Tenant } from "../src/tenant";

const MCP_URL = "http://example.com/mcp";
const PROTOCOL_VERSION = "2026-07-28";

const ORG_A = "org-a";
const ORG_B = "org-b";

const demoCompany: Tenant = {
  userId: "test-user",
  orgId: "demo-company",
  role: "admin",
};

const adminA: Tenant = { userId: "user-a", orgId: ORG_A, role: "admin" };
const memberB: Tenant = { userId: "user-b", orgId: ORG_B, role: "member" };

// The deployed Worker passes its own ExecutionContext; the tests only need the
// two methods the MCP handler may call.
const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

type McpResult = {
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

type JsonRpcResponse = {
  jsonrpc: "2.0";
  id: number;
  result?: McpResult;
  error?: { code: number; message: string; data?: unknown };
};

async function callMcp(
  handler: McpRequestHandler,
  method: string,
  params: Record<string, unknown>,
  id: number,
  name?: string,
): Promise<JsonRpcResponse> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": PROTOCOL_VERSION,
    "Mcp-Method": method,
  };

  if (name !== undefined) headers["Mcp-Name"] = name;

  const request = new Request(MCP_URL, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params: {
        ...params,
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

  const response = await handler(request, env, ctx);
  expect(response.status).toBe(200);

  if (response.headers.get("content-type")?.includes("application/json")) {
    return (await response.json()) as JsonRpcResponse;
  }

  const body = await response.text();
  const messages = body
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map(
      (line) => JSON.parse(line.slice("data:".length).trim()) as JsonRpcResponse,
    );

  const reply = messages.find((message) => message.id === id);
  if (!reply) {
    throw new Error(`No JSON-RPC response for id ${id} in: ${body}`);
  }

  return reply;
}

function callTool(
  handler: McpRequestHandler,
  name: string,
  args: Record<string, unknown>,
  id: number,
): Promise<JsonRpcResponse> {
  return callMcp(handler, "tools/call", { name, arguments: args }, id, name);
}

async function clearAuthData(): Promise<void> {
  await env.AUTH_DB.batch([
    env.AUTH_DB.prepare("DELETE FROM member"),
    env.AUTH_DB.prepare("DELETE FROM organization"),
    env.AUTH_DB.prepare('DELETE FROM "user"'),
  ]);
}

async function seedMember(options: {
  userId: string;
  orgId: string;
  role: string;
  name?: string;
}): Promise<void> {
  const now = new Date().toISOString();
  const name = options.name ?? options.userId;

  await env.AUTH_DB.batch([
    env.AUTH_DB.prepare(
      'INSERT OR IGNORE INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") VALUES (?1, ?2, ?3, 1, ?4, ?4)',
    ).bind(options.userId, name, `${options.userId}@example.com`, now),
    env.AUTH_DB.prepare(
      'INSERT OR IGNORE INTO organization (id, name, slug, "createdAt") VALUES (?1, ?2, ?3, ?4)',
    ).bind(options.orgId, `${options.orgId} company`, options.orgId, now),
    env.AUTH_DB.prepare(
      'INSERT OR IGNORE INTO member (id, "organizationId", "userId", role, "createdAt") VALUES (?1, ?2, ?3, ?4, ?5)',
    ).bind(
      `member-${options.userId}-${options.orgId}`,
      options.orgId,
      options.userId,
      options.role,
      now,
    ),
  ]);
}

// The Workers test runtime starts with an empty D1 database, so apply the
// committed Better Auth migration once, exactly as a deployed database gets it.
beforeAll(async () => {
  const { results } = await env.AUTH_DB.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'user'",
  ).all();

  if (results.length === 0) {
    await env.AUTH_DB.exec(authMigrationSql);
  }
});

beforeEach(async () => {
  await clearAuthData();
});

describe("sales question catalog", () => {
  it("has ten named questions with fixed, parameterized SQL", () => {
    expect(BUSINESS_QUESTION_NAMES).toHaveLength(10);
    expect(new Set(BUSINESS_QUESTION_NAMES).size).toBe(10);

    for (const name of BUSINESS_QUESTION_NAMES) {
      const { sql, description } = BUSINESS_QUESTIONS[name];
      expect(description.length).toBeGreaterThan(0);
      // The only parameter is the caller's organization.
      expect(sql).toContain("$1");
      expect(sql).not.toContain("$2");
      // No template interpolation: the model cannot inject SQL.
      expect(sql).not.toContain("${");
      expect(sql.toLowerCase()).not.toMatch(/\b(insert|update|delete|drop|alter)\b/);
    }
  });

  it("has flat and normalized versions of each comparison", () => {
    expect(DESIGN_COMPARISON_NAMES.length).toBeGreaterThanOrEqual(3);

    for (const name of DESIGN_COMPARISON_NAMES) {
      const comparison = DESIGN_COMPARISONS[name];
      expect(comparison.flat).toContain("staging.flat_sales");
      expect(comparison.flat).toContain("$1");
      expect(comparison.normalized).toContain("$1");
      expect(comparison.normalized).not.toContain("staging.flat_sales");
    }
  });
});

describe("roles", () => {
  it("lets an admin list the company's members", async () => {
    await seedMember({ userId: adminA.userId, orgId: ORG_A, role: "admin" });

    const response = await callTool(
      mcpFetch(adminA),
      "list_company_members",
      {},
      1,
    );

    expect(response.result?.isError, response.result?.content?.[0]?.text).not.toBe(true);
    const members = response.result?.structuredContent?.members as Array<{
      id: string;
      role: string;
    }>;
    expect(members).toHaveLength(1);
    expect(members[0]?.id).toBe(adminA.userId);
    expect(members[0]?.role).toBe("admin");
  });

  it("refuses a member with a 403-style error", async () => {
    await seedMember({ userId: memberB.userId, orgId: ORG_B, role: "member" });

    const response = await callTool(
      mcpFetch(memberB),
      "list_company_members",
      {},
      1,
    );

    expect(response.error).toBeUndefined();
    expect(response.result?.isError).toBe(true);
    expect(response.result?.content?.[0]?.text).toContain("admin role");
    expect(response.result?.content?.[0]?.text).toContain("403");
  });
});

describe("resolveTenant", () => {
  it("reads the company and role from the membership table, not the token", async () => {
    await seedMember({ userId: memberB.userId, orgId: ORG_B, role: "admin" });

    const tenant = await resolveTenant({
      sub: memberB.userId,
      "https://learn-mcp.panaversity.org/org": "org-not-a-member",
    });

    expect(tenant).toEqual({
      userId: memberB.userId,
      orgId: ORG_B,
      role: "admin",
    });
  });

  it("re-reads the role on every request, so a demotion applies at once", async () => {
    await seedMember({ userId: adminA.userId, orgId: ORG_A, role: "admin" });
    expect((await resolveTenant({ sub: adminA.userId }))?.role).toBe("admin");

    await env.AUTH_DB.prepare('UPDATE member SET role = ?1 WHERE "userId" = ?2')
      .bind("member", adminA.userId)
      .run();

    expect((await resolveTenant({ sub: adminA.userId }))?.role).toBe("member");
  });

  it("rejects a token with no subject or an unknown user", async () => {
    expect(await resolveTenant({})).toBeNull();
    expect(await resolveTenant({ sub: "nobody" })).toBeNull();
  });
});

// These tests need a real Postgres (a Neon branch made for the run, or a local
// Postgres) because DATABASE_URL is set. A mock could not catch a wrong SQL
// statement.
const hasDatabase = Boolean(env.DATABASE_URL);

describe.skipIf(!hasDatabase)("sales tools against a real database", () => {
  beforeAll(async () => {
    const { withDatabase } = await import("../src/db");
    // No outer transaction: each migration file manages its own.
    await withDatabase(
      async (client) => {
        await client.query("create schema if not exists public");
        await client.query(`
          create table if not exists public.schema_migrations (
            filename text primary key,
            applied_at timestamptz not null default now()
          )
        `);

        const migrations: Array<[string, string]> = [
          ["001_staging_flat_sales.sql", m001],
          ["002_normalize_1nf.sql", m002],
          ["003_normalize_2nf.sql", m003],
          ["004_normalize_3nf.sql", m004],
          ["005_seed_company.sql", m005],
        ];

        const { rows } = await client.query<{ filename: string }>(
          "select filename from public.schema_migrations",
        );
        const applied = new Set(rows.map((row) => row.filename));

        for (const [filename, sql] of migrations) {
          if (applied.has(filename)) continue;
          await client.query("begin");
          try {
            await client.query("set local search_path to public");
            await client.query(sql);
            await client.query(
              "insert into public.schema_migrations (filename) values ($1)",
              [filename],
            );
            await client.query("commit");
          } catch (error) {
            await client.query("rollback");
            throw error;
          }
        }
      },
      { transaction: false },
    );
  }, 120_000);

  it("describes the schema with composite keys and organization-scoped links", async () => {
    const response = await callTool(
      mcpFetch(demoCompany),
      "describe_schema",
      {},
      1,
    );
    expect(response.result?.isError, response.result?.content?.[0]?.text).not.toBe(true);

    const tables = response.result?.structuredContent?.tables as Array<{
      table: string;
      keys: Array<{ type: string; columns: string[]; references?: string }>;
    }>;

    const orders = tables.find((table) => table.table === "orders");
    expect(orders).toBeDefined();
    const ordersPk = orders?.keys.find((key) => key.type === "primary");
    expect(ordersPk?.columns).toEqual(["org_id", "order_id"]);

    const orderItems = tables.find((table) => table.table === "order_items");
    const productFk = orderItems?.keys.find(
      (key) => key.type === "foreign" && key.references?.includes("products"),
    );
    expect(productFk?.columns).toEqual(["org_id", "product_id"]);
  });

  it("answers a business question from the normalized tables", async () => {
    const response = await callTool(
      mcpFetch(demoCompany),
      "answer_business_question",
      { question: "monthly_revenue" },
      1,
    );
    expect(response.result?.isError, response.result?.content?.[0]?.text).not.toBe(true);

    const rows = response.result?.structuredContent?.rows as Array<{
      month: string;
      revenue: string;
    }>;
    expect(rows.length).toBeGreaterThan(0);
    expect(Number(rows[0]?.revenue)).toBeGreaterThan(0);
  });

  it("returns no rows for a company with no data, never another company's", async () => {
    const response = await callTool(
      mcpFetch({ ...demoCompany, orgId: "empty-company" }),
      "answer_business_question",
      { question: "top_products" },
      1,
    );
    expect(response.result?.isError, response.result?.content?.[0]?.text).not.toBe(true);
    expect(response.result?.structuredContent?.rows).toEqual([]);
  });

  it("shows the anomalies the flat design allows", async () => {
    const response = await callTool(
      mcpFetch(demoCompany),
      "compare_designs",
      { metric: "revenue_by_product" },
      1,
    );
    expect(response.result?.isError, response.result?.content?.[0]?.text).not.toBe(true);

    const anomalies = response.result?.structuredContent?.anomalies as {
      customerCityConflicts: unknown[];
      productPriceConflicts: unknown[];
      multiValuedCells: number;
    };
    expect(anomalies.customerCityConflicts.length).toBeGreaterThan(0);
    expect(anomalies.productPriceConflicts.length).toBeGreaterThan(0);
    expect(anomalies.multiValuedCells).toBeGreaterThan(0);
  });

  it("keeps the sale price when the catalog price changes", async () => {
    const { withDatabase } = await import("../src/db");
    const before = await withDatabase((client) =>
      client.query(
        "select unit_price from order_items where org_id = 'demo-company' order by order_id, product_id limit 1",
      ),
    );

    await withDatabase((client) =>
      client.query(
        "update products set list_price = list_price + 1000 where org_id = 'demo-company'",
      ),
    );

    const after = await withDatabase((client) =>
      client.query(
        "select unit_price from order_items where org_id = 'demo-company' order by order_id, product_id limit 1",
      ),
    );

    // The catalog changed, the recorded sale did not: that is why unit_price
    // is copied on purpose.
    expect(after.rows[0]?.unit_price).toEqual(before.rows[0]?.unit_price);

    await withDatabase((client) =>
      client.query(
        "update products set list_price = list_price - 1000 where org_id = 'demo-company'",
      ),
    );
  });
});
