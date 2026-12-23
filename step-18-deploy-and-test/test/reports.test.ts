import { env } from "cloudflare:workers";
import type { WorkflowStep } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import authMigrationSql from "../migrations/0001_auth.sql?raw";
import tenantsMigrationSql from "../migrations/0002_tenants.sql?raw";
import { forTenant } from "../src/db";
import { mcpFetch, type McpRequestHandler } from "../src/mcp";
import { confirmationToken } from "./confirm";
import { runSalesReport } from "../src/report-workflow";
import {
  REPORT_CONFIRM_EVENT,
  REPORT_CONFIRM_ORDER_COUNT,
  REPORT_PAGE_SIZE,
  TASK_TTL_MS,
  buildReportSummary,
  mergeReportPartials,
  partialFromPageRows,
  shortReportSummary,
  type ReportApproval,
  type ReportWorkflowBinding,
  type SalesReportParams,
  type WorkflowInstanceInfo,
} from "../src/reports";
import {
  askReportConfirmation,
  publishReportRun,
  readReportPageForWorkflow,
  saveReportReady,
} from "../src/report-service";
import { createReportTaskStore, taskPrincipal } from "../src/tasks";
import { tenantEnvelope, type Tenant } from "../src/tenant";

const MCP_URL = "http://example.com/mcp";
const PROTOCOL_VERSION = "2026-07-28";

// A client that declares the MCP Tasks extension. Without it the server keeps
// the plain start-and-poll tools.
const TASKS_CAPABILITIES = {
  extensions: { "io.modelcontextprotocol/tasks": {} },
};

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

type McpResult = {
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
  resultType?: string;
  taskId?: string;
  status?: string;
  inputRequests?: Record<string, unknown>;
  tools?: Array<{
    name: string;
    description?: string;
    inputSchema?: {
      properties?: Record<string, unknown>;
      additionalProperties?: boolean;
    };
    annotations?: {
      readOnlyHint?: boolean;
      destructiveHint?: boolean;
      idempotentHint?: boolean;
      openWorldHint?: boolean;
    };
  }>;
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
  capabilities: Record<string, unknown> = {},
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
          "io.modelcontextprotocol/clientCapabilities": capabilities,
        },
      },
    }),
  });

  const response = await handler(request, env, ctx);
  if (response.status !== 200) {
    throw new Error(`HTTP ${response.status}: ${await response.text()}`);
  }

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

async function callTool(
  handler: McpRequestHandler,
  name: string,
  args: Record<string, unknown>,
  id = 1,
  capabilities: Record<string, unknown> = {},
): Promise<JsonRpcResponse> {
  const first = await callMcp(
    handler,
    "tools/call",
    { name, arguments: args },
    id,
    name,
    capabilities,
  );
  // A destructive tool asks for confirmation first; answer it as a client
  // without elicitation would, by returning the sealed token.
  const token = confirmationToken(first);
  if (token === undefined) return first;
  return callMcp(
    handler,
    "tools/call",
    { name, arguments: { ...args, confirmation_token: token } },
    id,
    name,
    capabilities,
  );
}

function toolText(response: JsonRpcResponse): string {
  return response.result?.content?.[0]?.text ?? "";
}

function makeTenant(name: string): Tenant {
  return {
    userId: `reports-test-user-${name}`,
    orgId: `reports-test-org-${name}`,
    role: "member",
    tier: "shared",
  };
}

// ------------------------------ fake Workflow --------------------------------

type FakeInstance = {
  status: WorkflowInstanceInfo;
  events: Array<{ type: string; payload: unknown }>;
  waiters: Array<{ type: string; resolve: (payload: unknown) => void }>;
};

type CreatedWorkflow = { id?: string; params?: SalesReportParams };

type FakeWorkflow = {
  binding: ReportWorkflowBinding;
  created: CreatedWorkflow[];
  instances: Map<string, FakeInstance>;
  eventsSent: Array<{ id: string; type: string; payload: unknown }>;
  terminated: string[];
};

function fakeWorkflow(): FakeWorkflow {
  const created: CreatedWorkflow[] = [];
  const instances = new Map<string, FakeInstance>();
  const eventsSent: FakeWorkflow["eventsSent"] = [];
  const terminated: string[] = [];

  const ensure = (id: string): FakeInstance => {
    let instance = instances.get(id);
    if (!instance) {
      instance = { status: { status: "queued" }, events: [], waiters: [] };
      instances.set(id, instance);
    }
    return instance;
  };

  const binding: ReportWorkflowBinding = {
    async create(options) {
      const id = options.id ?? `run-${created.length + 1}`;
      if (created.some((entry) => entry.id === id)) {
        throw new Error("(instance.already_exists)");
      }
      created.push({ id, params: options.params });
      ensure(id);
      return { id };
    },
    async get(id) {
      const instance = ensure(id);
      return {
        async status() {
          return instance.status;
        },
        async sendEvent(event) {
          eventsSent.push({ id, type: event.type, payload: event.payload });
          const index = instance.waiters.findIndex(
            (waiter) => waiter.type === event.type,
          );
          if (index !== -1) {
            const [waiter] = instance.waiters.splice(index, 1);
            waiter!.resolve(event.payload);
          } else {
            // Workflows buffers an event sent before the run waits for it.
            instance.events.push(event);
          }
        },
        async terminate() {
          terminated.push(id);
          instance.status = { status: "terminated" };
        },
      };
    },
  };

  return { binding, created, instances, eventsSent, terminated };
}

type FakeStepOptions = {
  /** Return this approval payload straight away instead of waiting. */
  autoApproval?: ReportApproval;
  /** How to answer the large-report confirmation (default: accept). */
  confirmation?: "accept" | "decline" | "timeout";
  /** Make step.waitForEvent throw, as Workflows does when it times out. */
  timeout?: boolean;
  /** Run once before a named step runs (to change rights between steps). */
  beforeStep?: (name: string) => Promise<void> | void;
  /** Run a step twice, as Workflows does when its first attempt fails. */
  retryOnce?: string[];
  /** Called after a step finishes. */
  onStep?: (name: string) => void;
};

function createFakeStep(
  fake: FakeWorkflow,
  runId: string,
  options: FakeStepOptions = {},
): { step: WorkflowStep; steps: string[]; retried: string[] } {
  const steps: string[] = [];
  const retried: string[] = [];
  const retriedAlready = new Set<string>();
  const instance = fake.instances.get(runId);
  if (!instance) throw new Error(`No fake workflow instance ${runId}`);

  const step = {
    async do(
      name: string,
      configOrCallback: unknown,
      maybeCallback?: unknown,
    ): Promise<unknown> {
      await options.beforeStep?.(name);
      const callback = (
        typeof configOrCallback === "function"
          ? configOrCallback
          : maybeCallback
      ) as (context: unknown) => Promise<unknown>;
      steps.push(name);

      const attempt = (attemptNumber: number) =>
        callback({
          step: { name, count: 1 },
          attempt: attemptNumber,
          config: {},
        });

      const firstResult = await attempt(1);
      if (
        options.retryOnce?.includes(name) &&
        !retriedAlready.has(name)
      ) {
        retriedAlready.add(name);
        retried.push(name);
        // The first attempt already did its work, then the step failed. A
        // retry runs it again from the top, as Workflows does.
        const secondResult = await attempt(2);
        options.onStep?.(name);
        return secondResult;
      }

      options.onStep?.(name);
      return firstResult;
    },
    async sleep() {},
    async sleepUntil() {},
    async waitForEvent(
      _name: string,
      eventOptions: { type: string; timeout?: string },
    ): Promise<{ type: string; payload: unknown; timestamp: Date }> {
      // The large-report confirmation: answer like the task client would,
      // from the user who started the run, unless the test says otherwise.
      if (eventOptions.type === REPORT_CONFIRM_EVENT) {
        if (options.confirmation === "timeout") {
          throw new Error("The wait for confirmation timed out");
        }
        const started = fake.created.find((entry) => entry.id === runId);
        return {
          type: eventOptions.type,
          payload: {
            action: options.confirmation === "decline" ? "decline" : "accept",
            answeredBy: started?.params?.envelope.userId ?? "unknown",
          },
          timestamp: new Date(),
        };
      }

      if (options.timeout) {
        throw new Error(`The wait for ${eventOptions.type} timed out`);
      }
      if (options.autoApproval) {
        return {
          type: eventOptions.type,
          payload: options.autoApproval,
          timestamp: new Date(),
        };
      }

      const bufferedIndex = instance.events.findIndex(
        (event) => event.type === eventOptions.type,
      );
      if (bufferedIndex !== -1) {
        const [event] = instance.events.splice(bufferedIndex, 1);
        return {
          type: event!.type,
          payload: event!.payload,
          timestamp: new Date(),
        };
      }

      return await new Promise((resolve) => {
        instance.waiters.push({
          type: eventOptions.type,
          resolve: (payload) =>
            resolve({
              type: eventOptions.type,
              payload,
              timestamp: new Date(),
            }),
        });
      });
    },
  };

  return { step: step as unknown as WorkflowStep, steps, retried };
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

// ------------------------------ unit tests -----------------------------------

const pageRow = (
  order_id: string,
  month: string,
  customer_id: number,
  customer_name: string,
  lines: Array<{ product: string; quantity: number; unit_price: number }>,
) => ({
  order_id,
  month,
  customer_id,
  customer_name,
  customer_email: `${customer_name.toLowerCase().replace(" ", "-")}@example.com`,
  lines,
});

describe("report totals", () => {
  it("totals one page of orders by month, product and customer", () => {
    const partial = partialFromPageRows([
      pageRow("o1", "2025-01", 1, "Alpha", [
        { product: "Rice", quantity: 2, unit_price: 100 },
        { product: "Oil", quantity: 1, unit_price: 50 },
      ]),
      pageRow("o2", "2025-01", 2, "Beta", [
        { product: "Rice", quantity: 1, unit_price: 100 },
      ]),
    ]);

    expect(partial).toEqual({
      total_revenue: 350,
      total_orders: 2,
      total_units: 4,
      by_month: [{ month: "2025-01", revenue: 350, orders: 2 }],
      by_product: [
        { product: "Rice", units: 3, revenue: 300 },
        { product: "Oil", units: 1, revenue: 50 },
      ],
      by_customer: [
        {
          customer_id: 1,
          customer: "Alpha",
          email: "alpha@example.com",
          orders: 1,
          revenue: 250,
        },
        {
          customer_id: 2,
          customer: "Beta",
          email: "beta@example.com",
          orders: 1,
          revenue: 100,
        },
      ],
    });
  });

  it("merges page totals into the same result as totalling every order at once", () => {
    const rows = [
      pageRow("o1", "2025-01", 1, "Alpha", [
        { product: "Rice", quantity: 2, unit_price: 100.1 },
      ]),
      pageRow("o2", "2025-02", 1, "Alpha", [
        { product: "Oil", quantity: 1, unit_price: 50.05 },
      ]),
      pageRow("o3", "2025-02", 2, "Beta", [
        { product: "Rice", quantity: 1, unit_price: 100.1 },
      ]),
    ];
    const merged = mergeReportPartials([
      partialFromPageRows(rows.slice(0, 2)),
      partialFromPageRows(rows.slice(2)),
    ]);
    expect(merged).toEqual(partialFromPageRows(rows));
    expect(merged.total_revenue).toBe(350.35);
    expect(merged.by_month).toEqual([
      { month: "2025-01", revenue: 200.2, orders: 1 },
      { month: "2025-02", revenue: 150.15, orders: 2 },
    ]);
    expect(merged.by_customer[0]).toMatchObject({
      customer: "Alpha",
      orders: 2,
      revenue: 250.25,
    });
  });

  it("handles a year with no orders and picks the top rows for a short summary", () => {
    const empty = partialFromPageRows([]);
    expect(empty).toEqual({
      total_revenue: 0,
      total_orders: 0,
      total_units: 0,
      by_month: [],
      by_product: [],
      by_customer: [],
    });
    expect(
      shortReportSummary(buildReportSummary(2025, empty)),
    ).toEqual({
      year: 2025,
      total_revenue: 0,
      total_orders: 0,
      total_units: 0,
      top_month: null,
      top_product: null,
      top_customer: null,
    });

    const summary = buildReportSummary(
      2025,
      partialFromPageRows([
        pageRow("o1", "2025-03", 1, "Alpha", [
          { product: "Rice", quantity: 2, unit_price: 100 },
        ]),
        pageRow("o2", "2025-01", 2, "Beta", [
          { product: "Oil", quantity: 1, unit_price: 250 },
        ]),
      ]),
    );
    const short = shortReportSummary(summary);
    expect(short.top_month).toEqual({
      month: "2025-01",
      revenue: 250,
      orders: 1,
    });
    expect(short.top_product).toEqual({
      product: "Oil",
      units: 1,
      revenue: 250,
    });
    expect(short.top_customer?.customer).toBe("Beta");
  });
});

describe("report tool metadata", () => {
  it("advertises the report tools with the right annotations and no tenant fields", async () => {
    const handler = mcpFetch(makeTenant("report-metadata"));
    const response = await callMcp(handler, "tools/list", {}, 1);
    expect(response.error).toBeUndefined();
    const tools = response.result?.tools ?? [];

    const expected: Record<
      string,
      {
        readOnlyHint: boolean;
        destructiveHint: boolean;
        idempotentHint: boolean;
        openWorldHint: boolean;
      }
    > = {
      start_sales_report: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      get_report_status: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      approve_report: {
        readOnlyHint: false,
        // Publishing a report cannot be undone, so step 16 marks it
        // destructive and asks for confirmation.
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    };

    for (const [name, annotations] of Object.entries(expected)) {
      const tool = tools.find((entry) => entry.name === name);
      expect(tool, `tools/list is missing ${name}`).toBeDefined();
      expect(tool?.annotations, name).toMatchObject(annotations);
      expect(tool?.description?.length ?? 0, name).toBeGreaterThan(40);
      const properties = Object.keys(tool?.inputSchema?.properties ?? {});
      for (const forbidden of ["org_id", "orgId", "user_id", "userId"]) {
        expect(properties, `${name} accepts ${forbidden}`).not.toContain(
          forbidden,
        );
      }
    }

    const start = tools.find((tool) => tool.name === "start_sales_report");
    expect(Object.keys(start?.inputSchema?.properties ?? {})).toEqual(["year"]);
    const statusTool = tools.find((entry) => entry.name === "get_report_status");
    expect(Object.keys(statusTool?.inputSchema?.properties ?? {})).toEqual([
      "run_id",
    ]);
    const approveTool = tools.find((entry) => entry.name === "approve_report");
    expect(Object.keys(approveTool?.inputSchema?.properties ?? {})).toEqual([
      "run_id",
      "confirmation_token",
    ]);
  });

  it("rejects a bad year and an injected company field before starting anything", async () => {
    const handler = mcpFetch(makeTenant("report-validation"));

    const badYear = await callTool(handler, "start_sales_report", {
      year: 1999,
    });
    expect(badYear.result?.isError).toBe(true);
    expect(toolText(badYear)).toMatch(/2000/);

    const injection = await callTool(handler, "start_sales_report", {
      year: 2025,
      org_id: "some-other-company",
    });
    expect(injection.result?.isError).toBe(true);
  });
});

// --------------------------- database integration ---------------------------

const hasDatabase = Boolean(env.DATABASE_URL);

// Each forTenant call opens a fresh connection through Neon from the Workers
// test runtime, so the database tests can take longer than the 60s default.
const DB_TEST_TIMEOUT = 300_000;
const dbIt = (name: string, fn: () => Promise<void>) =>
  it(name, fn, DB_TEST_TIMEOUT);

const ORG_A = "reports-org-a";
const ORG_B = "reports-org-b";
const ADMIN_A = "reports-admin-a";
const MEMBER_A = "reports-member-a";
const ADMIN_B = "reports-admin-b";
const MEMBER_B = "reports-member-b";

const adminA: Tenant = {
  userId: ADMIN_A,
  orgId: ORG_A,
  role: "admin",
  tier: "shared",
};
const memberA: Tenant = {
  userId: MEMBER_A,
  orgId: ORG_A,
  role: "member",
  tier: "shared",
};
const adminB: Tenant = {
  userId: ADMIN_B,
  orgId: ORG_B,
  role: "admin",
  tier: "shared",
};
const memberB: Tenant = {
  userId: MEMBER_B,
  orgId: ORG_B,
  role: "member",
  tier: "shared",
};

type StartReportContent = {
  run_id: string;
  year: number;
  status: string;
  message: string;
};

type ReportStatusContent = {
  run_id: string;
  year: number;
  status: string;
  current_step: string;
  finished: boolean;
  error: string | null;
  summary: {
    year: number;
    total_revenue: number;
    total_orders: number;
    total_units: number;
    top_month: { month: string; revenue: number; orders: number } | null;
    top_product: { product: string; units: number; revenue: number } | null;
    top_customer: {
      customer_id: number;
      customer: string;
      email: string;
      orders: number;
      revenue: number;
    } | null;
  } | null;
  message: string;
};

function handlerFor(
  tenant: Tenant,
  workflow?: ReportWorkflowBinding,
): McpRequestHandler {
  return mcpFetch(tenant, workflow ? { workflow } : {});
}

async function seedMember(
  userId: string,
  orgId: string,
  role: string,
): Promise<void> {
  const now = new Date().toISOString();
  const id = `member-${userId}-${orgId}`;
  await env.AUTH_DB.batch([
    env.AUTH_DB.prepare(
      'INSERT OR IGNORE INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") VALUES (?1, ?2, ?3, 1, ?4, ?4)',
    ).bind(userId, userId, `${userId}@example.com`, now),
    env.AUTH_DB.prepare(
      'INSERT OR IGNORE INTO organization (id, name, slug, "createdAt") VALUES (?1, ?2, ?3, ?4)',
    ).bind(orgId, `${orgId} company`, orgId, now),
    env.AUTH_DB.prepare("DELETE FROM member WHERE id = ?1").bind(id),
    env.AUTH_DB.prepare(
      'INSERT INTO member (id, "organizationId", "userId", role, "createdAt") VALUES (?1, ?2, ?3, ?4, ?5)',
    ).bind(id, orgId, userId, role, now),
  ]);
}

async function removeMember(userId: string, orgId: string): Promise<void> {
  await env.AUTH_DB.prepare("DELETE FROM member WHERE id = ?1")
    .bind(`member-${userId}-${orgId}`)
    .run();
}

async function setMemberRole(
  userId: string,
  orgId: string,
  role: string,
): Promise<void> {
  await env.AUTH_DB.prepare("UPDATE member SET role = ?1 WHERE id = ?2")
    .bind(role, `member-${userId}-${orgId}`)
    .run();
}

async function clearOrgData(tenant: Tenant): Promise<void> {
  await forTenant(tenant, async (client) => {
    await client.query("delete from reports where org_id = $1", [
      tenant.orgId,
    ]);
    await client.query("delete from order_items where org_id = $1", [
      tenant.orgId,
    ]);
    await client.query("delete from orders where org_id = $1", [tenant.orgId]);
    await client.query("delete from products where org_id = $1", [
      tenant.orgId,
    ]);
    await client.query("delete from categories where org_id = $1", [
      tenant.orgId,
    ]);
    await client.query("delete from customers where org_id = $1", [
      tenant.orgId,
    ]);
  });
}

async function insertCustomer(
  tenant: Tenant,
  name: string,
  email: string,
): Promise<string> {
  return forTenant(tenant, async (client) => {
    const result = await client.query<{ customer_id: string }>(
      "insert into customers (org_id, name, email, city) values ($1, $2, $3, $4) returning customer_id",
      [tenant.orgId, name, email, "Karachi"],
    );
    return result.rows[0]!.customer_id;
  });
}

async function insertProduct(
  tenant: Tenant,
  name: string,
  listPrice: number,
): Promise<string> {
  return forTenant(tenant, async (client) => {
    const existing = await client.query<{ category_id: string }>(
      "select category_id from categories where org_id = $1 and name = $2",
      [tenant.orgId, "Report Category"],
    );
    const categoryId =
      existing.rows[0]?.category_id ??
      (
        await client.query<{ category_id: string }>(
          "insert into categories (org_id, name) values ($1, $2) returning category_id",
          [tenant.orgId, "Report Category"],
        )
      ).rows[0]!.category_id;
    const product = await client.query<{ product_id: string }>(
      "insert into products (org_id, category_id, name, list_price) values ($1, $2, $3, $4) returning product_id",
      [
        tenant.orgId,
        categoryId,
        name,
        listPrice,
      ],
    );
    return product.rows[0]!.product_id;
  });
}

async function insertOrder(
  tenant: Tenant,
  orderId: string,
  customerId: string,
  orderedAt: string,
  lines: Array<{ productId: string; quantity: number; unitPrice: number }>,
): Promise<void> {
  await forTenant(tenant, async (client) => {
    await client.query(
      "insert into orders (org_id, order_id, customer_id, ordered_at) values ($1, $2, $3, $4)",
      [tenant.orgId, orderId, customerId, orderedAt],
    );
    for (const line of lines) {
      await client.query(
        "insert into order_items (org_id, order_id, product_id, quantity, unit_price) values ($1, $2, $3, $4, $5)",
        [
          tenant.orgId,
          orderId,
          line.productId,
          line.quantity,
          line.unitPrice,
        ],
      );
    }
  });
}

/**
 * Seeds a fixed year for company A (four 2025 orders worth 800, plus one
 * 2024 order that the 2025 report must leave out). The expected totals are:
 * 800 revenue, 4 orders, 11 units, January the top month (350), Rice the top
 * product (500), Alpha Supplies the top customer (400).
 */
async function seedStandardOrders(tenant: Tenant): Promise<void> {
  const alpha = await insertCustomer(
    tenant,
    "Alpha Supplies",
    `alpha@${tenant.orgId}.example`,
  );
  const beta = await insertCustomer(
    tenant,
    "Beta Traders",
    `beta@${tenant.orgId}.example`,
  );
  const rice = await insertProduct(tenant, "Report Rice", 100);
  const oil = await insertProduct(tenant, "Report Oil", 50);

  await insertOrder(tenant, "rep-2025-001", alpha, "2025-01-15", [
    { productId: rice, quantity: 2, unitPrice: 100 },
    { productId: oil, quantity: 1, unitPrice: 50 },
  ]);
  await insertOrder(tenant, "rep-2025-002", beta, "2025-01-20", [
    { productId: rice, quantity: 1, unitPrice: 100 },
  ]);
  await insertOrder(tenant, "rep-2025-003", alpha, "2025-03-05", [
    { productId: oil, quantity: 3, unitPrice: 50 },
  ]);
  await insertOrder(tenant, "rep-2025-004", beta, "2025-11-11", [
    { productId: rice, quantity: 2, unitPrice: 100 },
    { productId: oil, quantity: 2, unitPrice: 50 },
  ]);
  await insertOrder(tenant, "rep-2024-999", alpha, "2024-12-31", [
    { productId: rice, quantity: 5, unitPrice: 100 },
  ]);
}

/** Seeds one 2025 order worth 700 for another company. */
async function seedOtherCompanyOrder(tenant: Tenant): Promise<void> {
  const buyer = await insertCustomer(
    tenant,
    "Beta Buyer",
    `buyer@${tenant.orgId}.example`,
  );
  const widget = await insertProduct(tenant, "Bulk Widget", 100);
  await insertOrder(tenant, "rep-b-2025-001", buyer, "2025-06-01", [
    { productId: widget, quantity: 7, unitPrice: 100 },
  ]);
}

async function seedManyOrders(tenant: Tenant, count: number): Promise<void> {
  const buyer = await insertCustomer(
    tenant,
    "Bulk Buyer",
    `bulk@${tenant.orgId}.example`,
  );
  const item = await insertProduct(tenant, "Bulk Item", 10);
  await forTenant(tenant, async (client) => {
    await client.query(
      `insert into orders (org_id, order_id, customer_id, ordered_at)
       select $1, 'bulk-' || lpad(g::text, 4, '0'), $2, date '2025-01-01' + (g % 28)
       from generate_series(1, $3::int) g`,
      [tenant.orgId, buyer, count],
    );
    await client.query(
      `insert into order_items (org_id, order_id, product_id, quantity, unit_price)
       select $1, 'bulk-' || lpad(g::text, 4, '0'), $2, 1, 10.00
       from generate_series(1, $3::int) g`,
      [tenant.orgId, item, count],
    );
  });
}

async function startReport(
  tenant: Tenant,
  year: number,
  workflow: ReportWorkflowBinding,
): Promise<StartReportContent> {
  const response = await callTool(
    handlerFor(tenant, workflow),
    "start_sales_report",
    { year },
  );
  expect(response.result?.isError, toolText(response)).not.toBe(true);
  return response.result?.structuredContent as StartReportContent;
}

async function reportStatus(
  tenant: Tenant,
  runId: string,
  workflow: ReportWorkflowBinding,
): Promise<ReportStatusContent> {
  const response = await callTool(
    handlerFor(tenant, workflow),
    "get_report_status",
    { run_id: runId },
  );
  expect(response.result?.isError, toolText(response)).not.toBe(true);
  return response.result?.structuredContent as ReportStatusContent;
}

function paramsOf(fake: FakeWorkflow, index: number): SalesReportParams {
  const params = fake.created[index]?.params;
  if (!params) throw new Error(`No workflow params at index ${index}`);
  return params;
}

describe.skipIf(!hasDatabase)(
  "sales report Workflow and tools against a real database",
  () => {
    beforeAll(async () => {
      const { results } = await env.AUTH_DB.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'user'",
      ).all();
      if (results.length === 0) {
        await env.AUTH_DB.exec(authMigrationSql);
      }

      const tenants = await env.AUTH_DB.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'tenants'",
      ).all();
      if (tenants.results.length === 0) {
        for (const statement of tenantsMigrationSql.split(";")) {
          const trimmed = statement
            .split(/\r?\n/)
            .filter((line) => !line.trim().startsWith("--"))
            .join("\n")
            .trim();
          if (trimmed.length > 0) await env.AUTH_DB.prepare(trimmed).run();
        }
      }
    }, 60_000);

    beforeEach(async () => {
      await seedMember(ADMIN_A, ORG_A, "admin");
      await seedMember(MEMBER_A, ORG_A, "member");
      await seedMember(ADMIN_B, ORG_B, "admin");
      await seedMember(MEMBER_B, ORG_B, "member");
      await clearOrgData(adminA);
      await clearOrgData(adminB);
    }, 120_000);

    dbIt("starts a report, waits for an admin's approval and publishes the short summary", async () => {
      await seedStandardOrders(memberA);
      const fake = fakeWorkflow();

      const started = await startReport(memberA, 2025, fake.binding);
      expect(started.run_id).toMatch(/^report-/);
      expect(started.year).toBe(2025);
      expect(started.status).toBe("queued");

      const params = paramsOf(fake, 0);
      expect(fake.created).toHaveLength(1);
      expect(fake.created[0]?.id).toBe(started.run_id);
      expect(params.envelope.orgId).toBe(ORG_A);
      expect(params.envelope.userId).toBe(MEMBER_A);
      expect(params.envelope.requestId.length).toBeGreaterThan(0);
      expect(params.reportId).toBe(started.run_id);
      expect(params.year).toBe(2025);

      const queued = await reportStatus(memberA, started.run_id, fake.binding);
      expect(queued.status).toBe("queued");
      expect(queued.finished).toBe(false);
      expect(queued.summary).toBeNull();
      expect(queued.message).toMatch(/queued to start/i);

      const reachedApproval = deferred();
      const fakeStep = createFakeStep(fake, started.run_id, {
        onStep: (name) => {
          if (name === "save report for approval") reachedApproval.resolve();
        },
      });
      const runPromise = runSalesReport(params, fakeStep.step);

      await reachedApproval.promise;
      const waiting = await reportStatus(memberA, started.run_id, fake.binding);
      expect(waiting.status).toBe("awaiting_approval");
      expect(waiting.current_step).toBe("awaiting_approval");
      expect(waiting.finished).toBe(false);
      expect(waiting.summary).toBeNull();
      expect(waiting.message).toMatch(/waiting for an admin/i);

      // A member cannot approve the report.
      const denied = await callTool(
        handlerFor(memberA, fake.binding),
        "approve_report",
        { run_id: started.run_id },
      );
      expect(denied.result?.isError).toBe(true);
      expect(toolText(denied)).toMatch(/admin/i);
      expect(fake.eventsSent).toHaveLength(0);

      // An admin can.
      const approval = await callTool(
        handlerFor(adminA, fake.binding),
        "approve_report",
        { run_id: started.run_id },
      );
      expect(approval.result?.isError, toolText(approval)).not.toBe(true);
      expect(approval.result?.structuredContent).toMatchObject({
        run_id: started.run_id,
        status: "approval_sent",
        approved_by: ADMIN_A,
      });
      expect(fake.eventsSent).toHaveLength(1);
      expect(fake.eventsSent[0]).toMatchObject({
        id: started.run_id,
        type: "report_approved",
        payload: { approvedBy: ADMIN_A },
      });

      const outcome = await runPromise;
      fake.instances.get(started.run_id)!.status = {
        status: "complete",
        output: outcome,
      };
      expect(outcome.status).toBe("published");
      expect(outcome.approved_by).toBe(ADMIN_A);
      expect(outcome.reason).toBeNull();

      expect(fakeStep.steps).toEqual([
        "check report size",
        "read orders page 1",
        "compute report totals",
        "save report for approval",
        "publish report",
      ]);

      const done = await reportStatus(memberA, started.run_id, fake.binding);
      expect(done.status).toBe("published");
      expect(done.finished).toBe(true);
      expect(done.error).toBeNull();
      expect(done.summary).toMatchObject({
        year: 2025,
        total_revenue: 800,
        total_orders: 4,
        total_units: 11,
        top_month: { month: "2025-01", revenue: 350, orders: 2 },
        top_product: { product: "Report Rice", units: 5, revenue: 500 },
        top_customer: {
          customer: "Alpha Supplies",
          orders: 2,
          revenue: 400,
        },
      });
      expect(done.message).toMatch(/published.*800/i);

      const again = await callTool(
        handlerFor(adminA, fake.binding),
        "approve_report",
        { run_id: started.run_id },
      );
      expect(again.result?.isError).toBe(true);
      expect(toolText(again)).toMatch(/already published/i);
    });

    dbIt("hides another company's run from status and approval and totals only its own orders", async () => {
      await seedStandardOrders(memberA);
      await seedOtherCompanyOrder(memberB);

      const fake = fakeWorkflow();
      const startedA = await startReport(memberA, 2025, fake.binding);
      const startedB = await startReport(memberB, 2025, fake.binding);

      const crossRead = await callTool(
        handlerFor(adminB, fake.binding),
        "get_report_status",
        { run_id: startedA.run_id },
      );
      expect(crossRead.result?.isError).toBe(true);
      expect(toolText(crossRead)).toMatch(/No report found/i);

      const crossApprove = await callTool(
        handlerFor(adminB, fake.binding),
        "approve_report",
        { run_id: startedA.run_id },
      );
      expect(crossApprove.result?.isError).toBe(true);
      expect(toolText(crossApprove)).toMatch(/No report found/i);
      expect(fake.eventsSent).toHaveLength(0);

      const reverseRead = await callTool(
        handlerFor(adminA, fake.binding),
        "get_report_status",
        { run_id: startedB.run_id },
      );
      expect(reverseRead.result?.isError).toBe(true);
      expect(toolText(reverseRead)).toMatch(/No report found/i);

      const outcomeA = await runSalesReport(
        paramsOf(fake, 0),
        createFakeStep(fake, startedA.run_id, {
          autoApproval: { approvedBy: ADMIN_A },
        }).step,
      );
      const outcomeB = await runSalesReport(
        paramsOf(fake, 1),
        createFakeStep(fake, startedB.run_id, {
          autoApproval: { approvedBy: ADMIN_B },
        }).step,
      );
      expect(outcomeA.status).toBe("published");
      expect(outcomeB.status).toBe("published");

      const statusA = await reportStatus(memberA, startedA.run_id, fake.binding);
      const statusB = await reportStatus(memberB, startedB.run_id, fake.binding);
      expect(statusA.summary?.total_revenue).toBe(800);
      expect(statusA.summary?.total_orders).toBe(4);
      expect(statusB.summary?.total_revenue).toBe(700);
      expect(statusB.summary?.total_orders).toBe(1);
      expect(statusB.summary?.top_product?.product).toBe("Bulk Widget");
    });

    dbIt("reads a long year in pages and counts every order once", async () => {
      const count = REPORT_PAGE_SIZE + 5;
      await seedManyOrders(memberA, count);
      await seedOtherCompanyOrder(memberB);

      const fake = fakeWorkflow();
      const started = await startReport(memberA, 2025, fake.binding);
      const fakeStep = createFakeStep(fake, started.run_id, {
        autoApproval: { approvedBy: ADMIN_A },
      });

      const outcome = await runSalesReport(paramsOf(fake, 0), fakeStep.step);
      expect(outcome.status).toBe("published");
      expect(fakeStep.steps[0]).toBe("check report size");
      expect(fakeStep.steps).toContain("apply the confirmation");
      expect(
        fakeStep.steps.filter((name) => name.startsWith("read orders page")),
      ).toEqual(["read orders page 1", "read orders page 2"]);

      const status = await reportStatus(memberA, started.run_id, fake.binding);
      expect(status.status).toBe("published");
      expect(status.summary).toMatchObject({
        year: 2025,
        total_revenue: count * 10,
        total_orders: count,
        total_units: count,
      });
    });

    dbIt("stops a large report when the user declines the confirmation", async () => {
      await seedManyOrders(memberA, REPORT_CONFIRM_ORDER_COUNT + 5);

      const fake = fakeWorkflow();
      const started = await startReport(memberA, 2025, fake.binding);
      const fakeStep = createFakeStep(fake, started.run_id, {
        confirmation: "decline",
        // Safety net: if the confirmation were accepted by mistake, the run
        // finishes instead of hanging on the approval wait.
        autoApproval: { approvedBy: ADMIN_A },
      });

      const outcome = await runSalesReport(paramsOf(fake, 0), fakeStep.step);
      expect(outcome.status).toBe("refused");
      expect(
        fakeStep.steps.filter((name) => name.startsWith("read orders page")),
      ).toEqual([]);
      expect(fakeStep.steps).toContain("apply the confirmation");

      const status = await reportStatus(memberA, started.run_id, fake.binding);
      expect(status.status).toBe("refused");
      expect(status.finished).toBe(true);
      expect(status.error).toMatch(/declined/i);
    });

    dbIt("ends refused when the approver is demoted between approval and publish", async () => {
      await seedStandardOrders(memberA);
      const fake = fakeWorkflow();
      const started = await startReport(memberA, 2025, fake.binding);
      const reachedApproval = deferred();

      const fakeStep = createFakeStep(fake, started.run_id, {
        onStep: (name) => {
          if (name === "save report for approval") reachedApproval.resolve();
        },
        beforeStep: async (name) => {
          if (name === "publish report") {
            // The approver was an admin when approve_report ran; the run has
            // not published yet. Demote them right before the publish check.
            await setMemberRole(ADMIN_A, ORG_A, "member");
          }
        },
      });
      const runPromise = runSalesReport(paramsOf(fake, 0), fakeStep.step);
      await reachedApproval.promise;

      const approval = await callTool(
        handlerFor(adminA, fake.binding),
        "approve_report",
        { run_id: started.run_id },
      );
      expect(approval.result?.isError, toolText(approval)).not.toBe(true);

      const outcome = await runPromise;
      expect(outcome.status).toBe("refused");
      expect(outcome.approved_by).toBeNull();
      expect(outcome.reason).toMatch(/no longer an admin/i);

      const status = await reportStatus(memberA, started.run_id, fake.binding);
      expect(status.status).toBe("refused");
      expect(status.finished).toBe(true);
      expect(status.summary).toBeNull();
      expect(status.error).toMatch(/no longer an admin/i);
      expect(status.message).toMatch(/refused.*not published/i);
      expect(status.message).toMatch(/start_sales_report/);
    });

    dbIt("ends refused when the starter is removed between approval and publish", async () => {
      await seedStandardOrders(memberA);
      const fake = fakeWorkflow();
      const started = await startReport(memberA, 2025, fake.binding);
      const reachedApproval = deferred();

      const fakeStep = createFakeStep(fake, started.run_id, {
        onStep: (name) => {
          if (name === "save report for approval") reachedApproval.resolve();
        },
        beforeStep: async (name) => {
          if (name === "publish report") {
            await removeMember(MEMBER_A, ORG_A);
          }
        },
      });
      const runPromise = runSalesReport(paramsOf(fake, 0), fakeStep.step);
      await reachedApproval.promise;

      const approval = await callTool(
        handlerFor(adminA, fake.binding),
        "approve_report",
        { run_id: started.run_id },
      );
      expect(approval.result?.isError, toolText(approval)).not.toBe(true);

      const outcome = await runPromise;
      expect(outcome.status).toBe("refused");
      expect(outcome.reason).toMatch(/no longer a member/i);

      // The admin who approved can still read the company's report status.
      const status = await reportStatus(adminA, started.run_id, fake.binding);
      expect(status.status).toBe("refused");
      expect(status.finished).toBe(true);
      expect(status.summary).toBeNull();
      expect(status.error).toMatch(/no longer a member/i);
    });

    dbIt("ends refused when no approval arrives before the timeout", async () => {
      await seedStandardOrders(memberA);
      const fake = fakeWorkflow();
      const started = await startReport(memberA, 2025, fake.binding);

      const fakeStep = createFakeStep(fake, started.run_id, { timeout: true });
      const outcome = await runSalesReport(paramsOf(fake, 0), fakeStep.step);
      expect(outcome.status).toBe("refused");
      expect(outcome.reason).toMatch(/No approval arrived within 7 days/i);

      const status = await reportStatus(memberA, started.run_id, fake.binding);
      expect(status.status).toBe("refused");
      expect(status.finished).toBe(true);
      expect(status.error).toMatch(/No approval arrived/i);
    });

    dbIt("keeps total, status and publish idempotent when a step runs twice", async () => {
      await seedStandardOrders(memberA);
      const fake = fakeWorkflow();
      const started = await startReport(memberA, 2025, fake.binding);
      const params = paramsOf(fake, 0);

      // A page read and its progress update can safely run again.
      const page = await readReportPageForWorkflow(params, 1, "");
      const pageAgain = await readReportPageForWorkflow(params, 1, "");
      expect(pageAgain).toEqual(page);
      expect(page.next_cursor).toBeNull();

      const summary = buildReportSummary(
        2025,
        mergeReportPartials([page.partial]),
      );
      expect(await saveReportReady(params, summary)).toEqual({ saved: true });
      expect(await saveReportReady(params, summary)).toEqual({ saved: true });

      const waiting = await reportStatus(memberA, started.run_id, fake.binding);
      expect(waiting.status).toBe("awaiting_approval");

      const approval: ReportApproval = {
        approvedBy: ADMIN_A,
        approvedAt: new Date().toISOString(),
      };
      const first = await publishReportRun(params, approval);
      expect(first).toMatchObject({
        run_id: started.run_id,
        status: "published",
        approved_by: ADMIN_A,
      });
      const second = await publishReportRun(params, approval);
      expect(second).toEqual(first);

      // A retry after the approver lost the right still returns the saved
      // published outcome instead of changing a finished report.
      await setMemberRole(ADMIN_A, ORG_A, "member");
      const third = await publishReportRun(params, approval);
      expect(third).toEqual(first);

      const status = await reportStatus(memberA, started.run_id, fake.binding);
      expect(status.status).toBe("published");
      expect(status.summary?.total_revenue).toBe(800);

      const rows = await forTenant(memberA, async (client) => {
        const result = await client.query<{ count: string }>(
          "select count(*)::text as count from reports where org_id = $1 and report_id = $2",
          [ORG_A, started.run_id],
        );
        return result.rows;
      });
      expect(rows[0]?.count).toBe("1");
    });

    dbIt("retries transient step failures without duplicating or losing work", async () => {
      await seedStandardOrders(memberA);
      const fake = fakeWorkflow();
      const started = await startReport(memberA, 2025, fake.binding);

      const fakeStep = createFakeStep(fake, started.run_id, {
        autoApproval: {
          approvedBy: ADMIN_A,
          approvedAt: new Date().toISOString(),
        },
        retryOnce: [
          "read orders page 1",
          "save report for approval",
          "publish report",
        ],
      });

      const outcome = await runSalesReport(paramsOf(fake, 0), fakeStep.step);
      expect(outcome.status).toBe("published");
      expect(fakeStep.retried).toEqual([
        "read orders page 1",
        "save report for approval",
        "publish report",
      ]);

      const status = await reportStatus(memberA, started.run_id, fake.binding);
      expect(status.status).toBe("published");
      expect(status.summary).toMatchObject({
        year: 2025,
        total_revenue: 800,
        total_orders: 4,
        total_units: 11,
      });
    });

    dbIt("shows a plain workflow failure and what to do next", async () => {
      await seedStandardOrders(memberA);
      const fake = fakeWorkflow();
      const started = await startReport(memberA, 2025, fake.binding);
      fake.instances.get(started.run_id)!.status = {
        status: "errored",
        error: {
          name: "Error",
          message: "Neon timeout while reading orders\n    at step (worker.js:1:1)",
        },
      };

      const status = await reportStatus(memberA, started.run_id, fake.binding);
      expect(status.status).toBe("failed");
      expect(status.finished).toBe(true);
      expect(status.error).toBe("Neon timeout while reading orders");
      expect(status.summary).toBeNull();
      expect(status.message).toMatch(/failed at step/);
      expect(status.message).toMatch(/Neon timeout while reading orders/);
      expect(status.message).toMatch(/start_sales_report/);
      expect(status.message).not.toMatch(/worker\.js/);
    });

    dbIt("marks a report failed when the Workflow cannot be started", async () => {
      await seedStandardOrders(memberA);
      const failing: ReportWorkflowBinding = {
        async create() {
          throw new Error("Workflows binding unavailable");
        },
        async get() {
          throw new Error("no instance");
        },
      };

      const response = await callTool(
        handlerFor(memberA, failing),
        "start_sales_report",
        { year: 2025 },
      );
      expect(response.result?.isError).toBe(true);
      expect(toolText(response)).toMatch(/Could not start the report workflow/i);
      expect(toolText(response)).toMatch(/Workflows binding unavailable/);

      const rows = await forTenant(memberA, async (client) => {
        const result = await client.query<{
          report_id: string;
          status: string;
          error_reason: string;
        }>(
          "select report_id, status, error_reason from reports where org_id = $1",
          [ORG_A],
        );
        return result.rows;
      });
      expect(rows).toHaveLength(1);
      expect(rows[0]?.status).toBe("failed");
      expect(rows[0]?.error_reason).toMatch(/Workflows binding unavailable/);

      const status = await reportStatus(
        memberA,
        rows[0]!.report_id,
        fakeWorkflow().binding,
      );
      expect(status.status).toBe("failed");
      expect(status.finished).toBe(true);
      expect(status.error).toMatch(/Workflows binding unavailable/);
    });

    // ---------------------------- MCP tasks --------------------------------

    dbIt("starts a report as an MCP task and hands back the Workflow instance ID", async () => {
      await seedStandardOrders(memberA);
      const fake = fakeWorkflow();
      const handler = handlerFor(memberA, fake.binding);

      const response = await callTool(
        handler,
        "start_sales_report",
        { year: 2025 },
        1,
        TASKS_CAPABILITIES,
      );
      expect(response.result?.isError, toolText(response)).not.toBe(true);
      expect(response.result?.resultType).toBe("task");
      const taskId = response.result?.taskId;
      expect(typeof taskId).toBe("string");

      const started = fake.created.at(-1);
      expect(started?.id).toBe(taskId);
      expect(started?.params?.envelope.orgId).toBe(memberA.orgId);
      expect(started?.params?.envelope.userId).toBe(memberA.userId);

      const poll = await callMcp(
        handler,
        "tasks/get",
        { taskId },
        2,
        String(taskId),
        TASKS_CAPABILITIES,
      );
      expect(poll.result?.taskId).toBe(taskId);
      expect(poll.result?.status).toBe("working");
    });

    dbIt("refuses another company's task ID for get and cancel", async () => {
      const fake = fakeWorkflow();
      const started = await callTool(
        handlerFor(memberA, fake.binding),
        "start_sales_report",
        { year: 2025 },
        1,
        TASKS_CAPABILITIES,
      );
      const taskId = started.result?.taskId as string;
      expect(typeof taskId).toBe("string");

      const other = handlerFor(memberB, fake.binding);
      const got = await callMcp(
        other,
        "tasks/get",
        { taskId },
        2,
        taskId,
        TASKS_CAPABILITIES,
      );
      expect(got.result).toBeUndefined();
      expect(got.error?.message).toBe("Task not found");

      const cancelled = await callMcp(
        other,
        "tasks/cancel",
        { taskId },
        3,
        taskId,
        TASKS_CAPABILITIES,
      );
      expect(cancelled.result).toBeUndefined();
      expect(cancelled.error?.message).toBe("Task not found");
      // The foreign caller's cancel did nothing to the real run.
      expect(fake.terminated).not.toContain(taskId);
    });

    dbIt("shows a pending confirmation as input_required and resumes the Workflow when answered", async () => {
      const fake = fakeWorkflow();
      const store = createReportTaskStore({ workflow: fake.binding });
      const principal = taskPrincipal(memberA);
      const envelope = tenantEnvelope(memberA, "task-request-1");

      const created = await store.create({
        ttlMs: TASK_TTL_MS,
        principal,
        context: { envelope, year: 2025 },
      });

      await askReportConfirmation(
        { envelope, reportId: created.taskId, year: 2025 },
        REPORT_CONFIRM_ORDER_COUNT + 1,
      );

      const waiting = await store.get(created.taskId, { principal });
      expect(waiting?.status).toBe("input_required");
      const requests = (
        waiting as { inputRequests?: Record<string, { method: string }> }
      ).inputRequests;
      expect(requests?.confirm_large_report?.method).toBe(
        "elicitation/create",
      );

      const accepted = await store.update(
        created.taskId,
        { confirm_large_report: { action: "accept", content: { confirm: true } } },
        { principal },
      );
      expect(accepted).toBe(true);
      expect(fake.eventsSent.at(-1)).toMatchObject({
        id: created.taskId,
        type: REPORT_CONFIRM_EVENT,
        payload: { action: "accept", answeredBy: memberA.userId },
      });

      const resumed = await store.get(created.taskId, { principal });
      expect(resumed?.status).toBe("working");
    });

    dbIt("cancels a task and terminates its Workflow run", async () => {
      const fake = fakeWorkflow();
      const store = createReportTaskStore({ workflow: fake.binding });
      const principal = taskPrincipal(memberA);

      const created = await store.create({
        ttlMs: TASK_TTL_MS,
        principal,
        context: { envelope: tenantEnvelope(memberA, "task-request-2"), year: 2025 },
      });

      expect(await store.cancel(created.taskId, { principal })).toBe(true);
      expect(fake.terminated).toContain(created.taskId);

      const after = await store.get(created.taskId, { principal });
      expect(after?.status).toBe("cancelled");
    });

    dbIt("cancels the task when its user was removed while it waited for input", async () => {
      const fake = fakeWorkflow();
      const store = createReportTaskStore({ workflow: fake.binding });
      const removed = makeTenant("tasks-removed");
      await seedMember(removed.userId, removed.orgId, "member");

      const principal = taskPrincipal(removed);
      const envelope = tenantEnvelope(removed, "task-request-3");
      const created = await store.create({
        ttlMs: TASK_TTL_MS,
        principal,
        context: { envelope, year: 2025 },
      });

      await askReportConfirmation(
        { envelope, reportId: created.taskId, year: 2025 },
        REPORT_CONFIRM_ORDER_COUNT + 1,
      );

      // The company removed the user while the task was waiting.
      await removeMember(removed.userId, removed.orgId);

      const accepted = await store.update(
        created.taskId,
        { confirm_large_report: { action: "accept", content: { confirm: true } } },
        { principal },
      );
      expect(accepted).toBe(true);

      const after = await store.get(created.taskId, { principal });
      expect(after?.status).toBe("cancelled");
      expect(fake.terminated).toContain(created.taskId);
      expect(fake.eventsSent.map((event) => event.id)).not.toContain(
        created.taskId,
      );
    });
  },
);
