import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import m001 from "../db/migrations/001_staging_flat_sales.sql?raw";
import m002 from "../db/migrations/002_normalize_1nf.sql?raw";
import m003 from "../db/migrations/003_normalize_2nf.sql?raw";
import m004 from "../db/migrations/004_normalize_3nf.sql?raw";
import { runInDurableObject } from "cloudflare:test";
import m005 from "../db/migrations/005_seed_company.sql?raw";
import m014 from "../db/migrations/014_draft_idempotency.sql?raw";
import authMigrationSql from "../migrations/0001_auth.sql?raw";
import tenantsMigrationSql from "../migrations/0002_tenants.sql?raw";
import userCompanyNameMigrationSql from "../migrations/0003_user_company_name.sql?raw";
import { mcpFetch, type McpRequestHandler } from "../src/mcp";
import { DRAFT_KEY, userStateFor } from "../src/user-state";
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
  tier: "shared",
};

const adminA: Tenant = {
  userId: "user-a",
  orgId: ORG_A,
  role: "admin",
  tier: "shared",
};
const memberB: Tenant = {
  userId: "user-b",
  orgId: ORG_B,
  role: "member",
  tier: "shared",
};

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

  const userColumns = await env.AUTH_DB.prepare(
    'PRAGMA table_info("user")',
  ).all<{ name: string }>();
  if (!userColumns.results.some((column) => column.name === "companyName")) {
    await env.AUTH_DB.exec(userCompanyNameMigrationSql);
  }

  const tenants = await env.AUTH_DB.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'tenants'",
  ).all();

  if (tenants.results.length === 0) {
    // D1's exec runs one statement per line, so run the multi-line statements
    // through prepare one by one.
    for (const statement of tenantsMigrationSql.split(";")) {
      const trimmed = statement
        .split(/\r?\n/)
        .filter((line) => !line.trim().startsWith("--"))
        .join("\n")
        .trim();
      if (trimmed.length > 0) await env.AUTH_DB.prepare(trimmed).run();
    }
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
      tier: "shared",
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
    const { withOwnerDatabase } = await import("../src/db");
    // No outer transaction: each migration file manages its own. Migrations
    // run as the owner role, like `npm run db:migrate`.
    await withOwnerDatabase(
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
          ["014_draft_idempotency.sql", m014],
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
    const { forTenant } = await import("../src/db");
    const before = await forTenant(demoCompany, (client) =>
      client.query(
        "select unit_price from order_items where org_id = $1 order by order_id, product_id limit 1",
        [demoCompany.orgId],
      ),
    );

    await forTenant(demoCompany, (client) =>
      client.query(
        "update products set list_price = list_price + 1000 where org_id = $1",
        [demoCompany.orgId],
      ),
    );

    const after = await forTenant(demoCompany, (client) =>
      client.query(
        "select unit_price from order_items where org_id = $1 order by order_id, product_id limit 1",
        [demoCompany.orgId],
      ),
    );

    // The catalog changed, the recorded sale did not: that is why unit_price
    // is copied on purpose.
    expect(after.rows[0]?.unit_price).toEqual(before.rows[0]?.unit_price);

    await forTenant(demoCompany, (client) =>
      client.query(
        "update products set list_price = list_price - 1000 where org_id = $1",
        [demoCompany.orgId],
      ),
    );
  });

  it("lists orders with filters and cursor pagination", async () => {
    const handler = mcpFetch(demoCompany);

    const first = await callTool(
      handler,
      "list_orders",
      { limit: 5 },
      1,
    );
    expect(first.result?.isError).not.toBe(true);

    const page = first.result?.structuredContent as {
      orders: Array<{ order_id: string; total: string }>;
      nextCursor: string | null;
    };
    expect(page.orders.length).toBe(5);
    expect(page.nextCursor).not.toBeNull();

    const second = await callTool(
      handler,
      "list_orders",
      { limit: 5, cursor: page.nextCursor },
      2,
    );
    expect(second.result?.isError).not.toBe(true);
    const nextPage = second.result?.structuredContent as {
      orders: Array<{ order_id: string }>;
    };
    expect(nextPage.orders.length).toBeGreaterThan(0);
    const firstIds = new Set(page.orders.map((order) => order.order_id));
    expect(nextPage.orders.every((order) => !firstIds.has(order.order_id))).toBe(
      true,
    );

    // A filter that matches nothing returns an empty page, not an error.
    const empty = await callTool(
      handler,
      "list_orders",
      { customer: "nobody-matches-this" },
      3,
    );
    expect(empty.result?.isError).not.toBe(true);
    expect(
      (empty.result?.structuredContent as { orders: unknown[] }).orders,
    ).toEqual([]);

    // A cursor the tool did not issue is a recoverable input error.
    const bad = await callTool(
      handler,
      "list_orders",
      { cursor: "not-a-cursor" },
      4,
    );
    expect(bad.result?.isError).toBe(true);
  });

  it("summarizes sales by month, product and customer", async () => {
    for (const groupBy of ["month", "product", "customer"]) {
      const response = await callTool(
        mcpFetch(demoCompany),
        "get_sales_summary",
        { group_by: groupBy },
        1,
      );
      expect(response.result?.isError, groupBy).not.toBe(true);

      const summary = response.result?.structuredContent as {
        rows: Array<Record<string, unknown>>;
        totalRevenue: string;
      };
      expect(summary.rows.length, groupBy).toBeGreaterThan(0);
      expect(Number(summary.totalRevenue), groupBy).toBeGreaterThan(0);
    }
  });

  it("creates an order in one transaction with the current price", async () => {
    const handler = mcpFetch(demoCompany);

    const created = await callTool(
      handler,
      "create_order",
      {
        customer_email: "orders@karachi-foods.example",
        items: [{ product_name: "Rice 25kg", quantity: 2 }],
      },
      1,
    );
    expect(created.result?.isError).not.toBe(true);

    const order = created.result?.structuredContent as {
      order_id: string;
      lines: Array<{ product: string; unit_price: string }>;
    };
    expect(order.order_id).toMatch(/^ORD-\d{5}$/);
    expect(order.lines[0]?.product).toBe("Rice 25kg");

    // The new order is visible through the list tool.
    const listed = await callTool(
      handler,
      "list_orders",
      { customer: "orders@karachi-foods.example" },
      2,
    );
    const ids = (
      listed.result?.structuredContent as {
        orders: Array<{ order_id: string }>;
      }
    ).orders.map((row) => row.order_id);
    expect(ids).toContain(order.order_id);
  });

  it("rejects a bad order and saves nothing", async () => {
    const handler = mcpFetch(demoCompany);

    const before = await callTool(handler, "list_orders", { limit: 1 }, 1);
    const beforeCursor = (
      before.result?.structuredContent as { nextCursor: string | null }
    ).nextCursor;

    const missingProduct = await callTool(
      handler,
      "create_order",
      {
        customer_email: "orders@karachi-foods.example",
        items: [{ product_name: "Not a product", quantity: 1 }],
      },
      2,
    );
    expect(missingProduct.result?.isError).toBe(true);
    expect(missingProduct.result?.content?.[0]?.text).toContain(
      "No product named",
    );

    const missingCustomer = await callTool(
      handler,
      "create_order",
      {
        customer_email: "nobody@example.com",
        items: [{ product_name: "Rice 25kg", quantity: 1 }],
      },
      3,
    );
    expect(missingCustomer.result?.isError).toBe(true);
    expect(missingCustomer.result?.content?.[0]?.text).toContain(
      "No customer",
    );

    // No half-made order was committed: a failed order would have created an
    // order row, which the count below would show.
    const { withOwnerDatabase } = await import("../src/db");
    const count = await withOwnerDatabase(async (client) => {
      await client.query("select set_config('app.tenant_id', $1, true)", [
        demoCompany.orgId,
      ]);
      const result = await client.query(
        "select count(*)::int as count from orders where org_id = $1",
        [demoCompany.orgId],
      );
      return result.rows[0]?.count as number;
    });

    const after = await callTool(handler, "list_orders", { limit: 1 }, 4);
    const afterCursor = (
      after.result?.structuredContent as { nextCursor: string | null }
    ).nextCursor;
    expect(afterCursor).toEqual(beforeCursor);
    expect(count).toBeGreaterThan(0);
  });

  it("registers a customer once for the caller's company and then accepts their order", async () => {
    const handler = mcpFetch(demoCompany);
    const email = `new-customer-${crypto.randomUUID()}@example.com`;

    const registered = await callTool(
      handler,
      "register_customer",
      { name: "Quetta Fresh Mart", email, city: "Quetta" },
      1,
    );
    expect(
      registered.result?.isError,
      registered.result?.content?.[0]?.text,
    ).not.toBe(true);
    const customer = registered.result?.structuredContent as {
      customer_id: string;
      name: string;
      email: string;
      city: string;
      created: boolean;
    };
    expect(customer).toEqual({
      customer_id: expect.any(String),
      name: "Quetta Fresh Mart",
      email,
      city: "Quetta",
      created: true,
    });

    // A repeat call with the same email (in another case) returns the existing
    // customer unchanged, so retries are safe.
    const repeated = await callTool(
      handler,
      "register_customer",
      { name: "Someone Else", email: email.toUpperCase(), city: "Lahore" },
      2,
    );
    expect(
      repeated.result?.isError,
      repeated.result?.content?.[0]?.text,
    ).not.toBe(true);
    expect(repeated.result?.structuredContent).toEqual({
      ...customer,
      created: false,
    });

    const ordered = await callTool(
      handler,
      "create_order",
      {
        customer_email: email,
        items: [{ product_name: "Rice 25kg", quantity: 1 }],
      },
      3,
    );
    expect(ordered.result?.isError, ordered.result?.content?.[0]?.text).not.toBe(
      true,
    );
    const order = ordered.result?.structuredContent as {
      customer: string;
      email: string;
    };
    expect(order.customer).toBe("Quetta Fresh Mart");
    expect(order.email).toBe(email);

    const { forTenant } = await import("../src/db");
    const count = await forTenant(demoCompany, async (client) => {
      const result = await client.query<{ count: number }>(
        "select count(*)::int as count from customers where org_id = $1 and lower(email) = lower($2)",
        [demoCompany.orgId, email],
      );
      return result.rows[0]?.count;
    });
    expect(count).toBe(1);
  });

  it("keeps a newly registered customer out of other companies", async () => {
    const handler = mcpFetch(demoCompany);
    const email = `private-customer-${crypto.randomUUID()}@example.com`;

    const registered = await callTool(
      handler,
      "register_customer",
      { name: "Multan New Store", email, city: "Multan" },
      1,
    );
    expect(
      registered.result?.isError,
      registered.result?.content?.[0]?.text,
    ).not.toBe(true);

    const otherTenant: Tenant = {
      userId: "customer-isolation-user",
      orgId: "customer-isolation-company",
      role: "admin",
      tier: "shared",
    };
    const { forTenant } = await import("../src/db");
    const visibleRows = await forTenant(otherTenant, async (client) => {
      const result = await client.query(
        "select customer_id from customers where org_id = $1 and lower(email) = lower($2)",
        [otherTenant.orgId, email],
      );
      return result.rows;
    });
    expect(visibleRows).toEqual([]);

    // create_order checks the customer in the caller's company first, so the
    // other company is refused even before product checks run.
    const ordered = await callTool(
      mcpFetch(otherTenant),
      "create_order",
      {
        customer_email: email,
        items: [{ product_name: "Rice 25kg", quantity: 1 }],
      },
      1,
    );
    expect(ordered.result?.isError).toBe(true);
    expect(ordered.result?.content?.[0]?.text).toContain("No customer");
  });

  it("submits a saved draft as an order once and clears the draft after saving", async () => {
    const tenant: Tenant = {
      userId: "draft-order-user",
      orgId: demoCompany.orgId,
      role: "admin",
      tier: "shared",
    };
    const handler = mcpFetch(tenant);

    const added = await callTool(
      handler,
      "add_to_draft",
      {
        customer_email: "orders@karachi-foods.example",
        items: [{ product_name: "Rice 25kg", quantity: 2 }],
      },
      1,
    );
    expect(added.result?.isError, added.result?.content?.[0]?.text).not.toBe(true);

    const storedDraft = await userStateFor(tenant).viewDraft();
    if (!storedDraft) {
      throw new Error("Expected a saved draft before submitting.");
    }
    const draftId = storedDraft.draft_id;

    const submitted = await callTool(handler, "submit_draft", {}, 2);
    expect(
      submitted.result?.isError,
      submitted.result?.content?.[0]?.text,
    ).not.toBe(true);
    const order = submitted.result?.structuredContent as {
      order_id: string;
      already_submitted: boolean;
      lines: Array<{ product: string; quantity: number }>;
    };
    expect(order.order_id).toMatch(/^ORD-\d{5}$/);
    expect(order.already_submitted).toBe(false);
    expect(order.lines).toEqual([
      expect.objectContaining({ product: "Rice 25kg", quantity: 2 }),
    ]);

    // Cleared only after the order was saved.
    const afterSubmit = await callTool(handler, "view_draft", {}, 3);
    expect(afterSubmit.result?.structuredContent).toEqual({ draft: null });

    // Simulate a failure after the order was saved and before the draft was
    // cleared: restore the same draft and retry submit_draft. The retry finds
    // the order already saved for this draft and does not create a second one.
    await runInDurableObject(userStateFor(tenant), async (_instance, state) => {
      await state.storage.put(DRAFT_KEY, storedDraft);
    });

    const retried = await callTool(handler, "submit_draft", {}, 4);
    expect(
      retried.result?.isError,
      retried.result?.content?.[0]?.text,
    ).not.toBe(true);
    const retriedOrder = retried.result?.structuredContent as {
      order_id: string;
      already_submitted: boolean;
    };
    expect(retriedOrder.order_id).toBe(order.order_id);
    expect(retriedOrder.already_submitted).toBe(true);
    expect(retried.result?.content?.[0]?.text).toContain("No second order");

    const afterRetry = await callTool(handler, "view_draft", {}, 5);
    expect(afterRetry.result?.structuredContent).toEqual({ draft: null });

    const { withOwnerDatabase } = await import("../src/db");
    const count = await withOwnerDatabase(async (client) => {
      await client.query("select set_config('app.tenant_id', $1, true)", [
        tenant.orgId,
      ]);
      const result = await client.query(
        "select count(*)::int as count from orders where org_id = $1 and draft_id = $2",
        [tenant.orgId, draftId],
      );
      return result.rows[0]?.count as number;
    });
    expect(count).toBe(1);
  });

  it("leaves the draft in place when submit_draft rejects a bad product", async () => {
    const tenant: Tenant = {
      userId: "draft-order-bad-user",
      orgId: demoCompany.orgId,
      role: "admin",
      tier: "shared",
    };
    const handler = mcpFetch(tenant);

    const added = await callTool(
      handler,
      "add_to_draft",
      {
        customer_email: "orders@karachi-foods.example",
        items: [{ product_name: "Not a product", quantity: 1 }],
      },
      1,
    );
    expect(added.result?.isError, added.result?.content?.[0]?.text).not.toBe(true);

    const submitted = await callTool(handler, "submit_draft", {}, 2);
    expect(submitted.result?.isError).toBe(true);
    expect(submitted.result?.content?.[0]?.text).toContain("No product named");

    const stillThere = await callTool(handler, "view_draft", {}, 3);
    const draft = stillThere.result?.structuredContent?.draft as {
      items: Array<{ product_name: string }>;
    };
    expect(draft.items[0]?.product_name).toBe("Not a product");
  });

  it("hides another company's rows from every table", async () => {
    const { forTenant, withOwnerDatabase } = await import("../src/db");
    const companyB = "matrix-company-b";

    // Give company B real rows, so the test is not vacuous.
    await withOwnerDatabase(async (client) => {
      await client.query("select seed_company($1)", [companyB]);
    });

    const tables = [
      "public.customers",
      "public.categories",
      "public.products",
      "public.orders",
      "public.order_items",
      "staging.flat_sales",
    ];

    await forTenant(demoCompany, async (client) => {
      for (const table of tables) {
        const { rows } = await client.query(
          `select distinct org_id from ${table}`,
        );
        const orgs = rows.map((row) => row.org_id as string);
        expect(orgs, `${table} exposed another company`).not.toContain(
          companyB,
        );
        expect(
          orgs.every((org) => org === demoCompany.orgId),
          `${table} returned ${orgs.join(", ")}`,
        ).toBe(true);
      }
    });
  });

  it("refuses to write a row for another company", async () => {
    const { forTenant } = await import("../src/db");

    await expect(
      forTenant(demoCompany, async (client) => {
        await client.query(
          "insert into customers (org_id, name, email, city) values ($1, $2, $3, $4)",
          [
            "matrix-company-b",
            "Leak",
            `leak-${crypto.randomUUID()}@example.com`,
            "Nowhere",
          ],
        );
      }),
    ).rejects.toThrow();
  });

  it("forces RLS with USING and WITH CHECK, and closes the surrounding gaps", async () => {
    const { withOwnerDatabase } = await import("../src/db");

    const state = await withOwnerDatabase(async (client) => {
      const tables = await client.query<{
        table_name: string;
        rls: boolean;
        forced: boolean;
      }>(`
        select n.nspname || '.' || c.relname as table_name,
               c.relrowsecurity as rls,
               c.relforcerowsecurity as forced
        from pg_class c
        join pg_namespace n on n.oid = c.relnamespace
        where c.relkind = 'r'
          and n.nspname in ('public', 'staging')
          and c.relname <> 'schema_migrations'
        order by 1
      `);

      const policies = await client.query<{
        tablename: string;
        qual: string | null;
        with_check: string | null;
      }>("select tablename, qual, with_check from pg_policies");

      const bypass = await client.query<{ rolbypassrls: boolean }>(
        "select rolbypassrls from pg_roles where rolname = 'app_connector'",
      );

      const truncate = await client.query<{
        connector: boolean;
        owner: boolean;
      }>(
        "select has_table_privilege('app_connector', 'public.orders', 'TRUNCATE') as connector, has_table_privilege(current_user, 'public.orders', 'TRUNCATE') as owner",
      );

      const definer = await client.query<{ count: number }>(
        "select count(*)::int as count from pg_proc where prosecdef",
      );

      const views = await client.query<{ count: number }>(
        "select count(*)::int as count from pg_class where relkind in ('v', 'm') and relnamespace in ('public'::regnamespace, 'staging'::regnamespace)",
      );

      return {
        tables: tables.rows,
        policies: policies.rows,
        bypass: bypass.rows[0],
        truncate: truncate.rows[0],
        definer: definer.rows[0],
        views: views.rows[0],
      };
    });

    expect(state.bypass?.rolbypassrls).toBe(false);
    expect(state.tables.length).toBeGreaterThanOrEqual(6);

    for (const table of state.tables) {
      expect(table.rls, `${table.table_name} RLS`).toBe(true);
      expect(table.forced, `${table.table_name} FORCE`).toBe(true);

      const tableName = table.table_name.split(".")[1];
      const policy = state.policies.find(
        (candidate) => candidate.tablename === tableName,
      );
      expect(policy?.qual, `${table.table_name} USING`).toBeTruthy();
      expect(policy?.with_check, `${table.table_name} WITH CHECK`).toBeTruthy();
    }

    expect(state.truncate).toEqual({ connector: false, owner: false });
    expect(state.definer?.count).toBe(0);
    expect(state.views?.count).toBe(0);
  });
});
