import { env } from "cloudflare:workers";
import {
  createExecutionContext,
  createMessageBatch,
  getQueueResult,
} from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import authMigrationSql from "../migrations/0001_auth.sql?raw";
import tenantsMigrationSql from "../migrations/0002_tenants.sql?raw";
import { forTenant } from "../src/db";
import worker from "../src/index";
import {
  CsvImportError,
  IMPORT_BATCH_SIZE,
  MAX_IMPORT_CSV_CHARS,
  MAX_IMPORT_ROWS,
  ORDER_IMPORTS_DLQ,
  ORDER_IMPORTS_QUEUE,
  parseOrdersCsv,
  validateImportRowFields,
  type ImportQueuePayload,
} from "../src/imports";
import {
  planImportMessages,
  type ImportQueueProducer,
} from "../src/import-service";
import { mcpFetch, type McpRequestHandler } from "../src/mcp";
import { tenantEnvelope, type Tenant } from "../src/tenant";
import { confirmationToken } from "./confirm";

const MCP_URL = "http://example.com/mcp";
const PROTOCOL_VERSION = "2026-07-28";

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

type McpResult = {
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
  tools?: Array<{
    name: string;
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

async function callTool(
  handler: McpRequestHandler,
  name: string,
  args: Record<string, unknown>,
  id = 1,
): Promise<JsonRpcResponse> {
  const first = await callMcp(
    handler,
    "tools/call",
    { name, arguments: args },
    id,
    name,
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
  );
}

function toolText(response: JsonRpcResponse): string {
  return response.result?.content?.[0]?.text ?? "";
}

function makeTenant(name: string): Tenant {
  return {
    userId: `imports-test-user-${name}`,
    orgId: `imports-test-org-${name}`,
    role: "member",
    tier: "shared",
  };
}

const ORG_A = "imports-org-a";
const ORG_B = "imports-org-b";
const USER_A = "imports-user-a";
const USER_A2 = "imports-user-a2";
const USER_B = "imports-user-b";

const memberA: Tenant = {
  userId: USER_A,
  orgId: ORG_A,
  role: "member",
  tier: "shared",
};
const secondMemberA: Tenant = {
  userId: USER_A2,
  orgId: ORG_A,
  role: "member",
  tier: "shared",
};
const memberB: Tenant = {
  userId: USER_B,
  orgId: ORG_B,
  role: "member",
  tier: "shared",
};

const HEADER = "customer_email,product_name,quantity,ordered_at";

type FakeQueue = {
  queue: ImportQueueProducer;
  messages: ImportQueuePayload[];
};

function fakeQueue(options: { fail?: boolean } = {}): FakeQueue {
  const messages: ImportQueuePayload[] = [];
  const queue: ImportQueueProducer = {
    async sendBatch(batch) {
      if (options.fail) throw new Error("queue unavailable");
      messages.push(...batch.map((item) => item.body));
      return { success: true };
    },
  };
  return { queue, messages };
}

function handlerFor(
  tenant: Tenant,
  queue?: ImportQueueProducer,
): McpRequestHandler {
  return mcpFetch(tenant, queue ? { queue } : {});
}

async function runQueue(queueName: string, bodies: unknown[]) {
  const batch = createMessageBatch(
    queueName,
    bodies.map((body, index) => ({
      id: `msg-${index + 1}`,
      timestamp: new Date(1_700_000_000_000 + index),
      body,
      attempts: 1,
    })),
  );
  const execution = createExecutionContext();
  await worker.queue(batch, env, execution);
  return getQueueResult(batch, execution);
}

type StartContent = {
  import_id: string;
  status: string;
  total_rows: number;
  batches: number;
  message: string;
};

async function startImport(
  tenant: Tenant,
  csv: string,
  queue?: ImportQueueProducer,
): Promise<{ content: StartContent; fake: FakeQueue }> {
  const fake = queue ? undefined : fakeQueue();
  const response = await callTool(
    handlerFor(tenant, queue ?? fake!.queue),
    "bulk_import_orders",
    { csv },
  );
  expect(response.result?.isError, toolText(response)).not.toBe(true);
  return {
    content: response.result?.structuredContent as StartContent,
    fake: fake ?? { queue: queue!, messages: [] },
  };
}

type ImportStatus = {
  import_id: string;
  status: string;
  total_rows: number;
  rows_done: number;
  rows_failed: number;
  remaining_rows: number;
  finished: boolean;
  status_reason: string | null;
  failed_rows: Array<{ row_number: number; reason: string }>;
  failed_rows_truncated: boolean;
  failed_reasons: Array<{ reason: string; count: number }>;
  message: string;
};

async function readStatus(
  tenant: Tenant,
  importId: string,
): Promise<ImportStatus> {
  const response = await callTool(handlerFor(tenant), "get_import_status", {
    import_id: importId,
  });
  expect(response.result?.isError, toolText(response)).not.toBe(true);
  return response.result?.structuredContent as ImportStatus;
}

function splitMessage(
  message: ImportQueuePayload,
): [ImportQueuePayload, ImportQueuePayload] {
  expect(message.rows.length).toBe(2);
  return [
    { ...message, batchNumber: 1, rows: [message.rows[0]!] },
    { ...message, batchNumber: 2, rows: [message.rows[1]!] },
  ];
}

// ------------------------------ unit tests --------------------------------

describe("CSV parsing and row validation", () => {
  it("parses quoted values, BOM, blank lines and keeps each row's CSV line number", () => {
    const csv =
      `\uFEFF${HEADER}\n` +
      `"Buyer@Imports-A.example","Import Widget, large",2,2026-12-01\n` +
      `\n` +
      `buyer@imports-a.example,Import Widget,1,\n`;

    expect(parseOrdersCsv(csv)).toEqual([
      {
        row_number: 2,
        customer_email: "Buyer@Imports-A.example",
        product_name: "Import Widget, large",
        quantity: "2",
        ordered_at: "2026-12-01",
      },
      {
        row_number: 4,
        customer_email: "buyer@imports-a.example",
        product_name: "Import Widget",
        quantity: "1",
        ordered_at: "",
      },
    ]);
  });

  it("accepts header names in any letter case and with extra spaces", () => {
    const rows = parseOrdersCsv(
      ` Customer_Email , PRODUCT_NAME , quantity , Ordered_At \nbuyer@imports-a.example,Import Widget,1,\n`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.row_number).toBe(2);
  });

  it("rejects bad structure: empty, wrong header, wrong columns, quotes and limits", () => {
    expect(() => parseOrdersCsv("")).toThrow(CsvImportError);
    expect(() => parseOrdersCsv("  \n")).toThrow(/empty/i);
    expect(() => parseOrdersCsv(`${HEADER}\n`)).toThrow(/no data rows/i);
    expect(() =>
      parseOrdersCsv(
        "email,product_name,quantity,ordered_at\nbuyer@imports-a.example,Import Widget,1,\n",
      ),
    ).toThrow(/header/i);
    expect(() =>
      parseOrdersCsv(`${HEADER}\nbuyer@imports-a.example,Import Widget\n`),
    ).toThrow(/column/i);
    expect(() =>
      parseOrdersCsv(`${HEADER}\nbuyer@imports-a.example,"Import Widget,1,\n`),
    ).toThrow(/closing quote/i);
    expect(() =>
      parseOrdersCsv(`${HEADER}\nbuyer@imports-a.exa"mple,Import Widget,1,\n`),
    ).toThrow(/quote/i);
    expect(() =>
      parseOrdersCsv("a".repeat(MAX_IMPORT_CSV_CHARS + 1)),
    ).toThrow(/limit/i);
    expect(() =>
      parseOrdersCsv(
        `${HEADER}\n${Array.from(
          { length: MAX_IMPORT_ROWS + 1 },
          () => "b@x.co,Import Widget,1,",
        ).join("\n")}`,
      ),
    ).toThrow(/more than/i);
    expect(() =>
      parseOrdersCsv(
        `${HEADER}\nbuyer@imports-a.example,${"x".repeat(1_001)},1,\n`,
      ),
    ).toThrow(/longer than/i);
  });

  it("validates row values and fills an empty order date with today", () => {
    const valid = validateImportRowFields(
      {
        row_number: 2,
        customer_email: " Buyer@Imports-A.example ",
        product_name: " Import Widget ",
        quantity: " 3 ",
        ordered_at: "",
      },
      "2026-12-18",
    );
    expect(valid).toEqual({
      ok: true,
      value: {
        customerEmail: "buyer@imports-a.example",
        productName: "Import Widget",
        quantity: 3,
        orderedAt: "2026-12-18",
      },
    });

    const invalid: Array<[string, string, string, string, RegExp]> = [
      ["not-an-email", "Import Widget", "1", "", /email/i],
      ["buyer@imports-a.example", "", "1", "", /product name/i],
      ["buyer@imports-a.example", "Import Widget", "0", "", /quantity/i],
      ["buyer@imports-a.example", "Import Widget", "101", "", /quantity/i],
      ["buyer@imports-a.example", "Import Widget", "two", "", /quantity/i],
      [
        "buyer@imports-a.example",
        "Import Widget",
        "1",
        "2026-02-30",
        /date/i,
      ],
      [
        "buyer@imports-a.example",
        "Import Widget",
        "1",
        "01/03/2026",
        /date/i,
      ],
    ];

    for (const [email, product, quantity, date, pattern] of invalid) {
      const result = validateImportRowFields(
        {
          row_number: 2,
          customer_email: email,
          product_name: product,
          quantity,
          ordered_at: date,
        },
        "2026-12-18",
      );
      expect(result.ok, `${email} ${product} ${quantity} ${date}`).toBe(false);
      if (!result.ok) expect(result.reason).toMatch(pattern);
    }
  });

  it("plans batches of at most 50 rows wrapped in the tenant envelope", () => {
    expect(IMPORT_BATCH_SIZE).toBe(50);
    const envelope = tenantEnvelope(memberA, "req-plan");
    const rows = Array.from({ length: 120 }, (_, index) => ({
      row_number: index + 2,
      customer_email: `buyer${index}@imports-a.example`,
      product_name: "Import Widget",
      quantity: "1",
      ordered_at: "",
    }));

    const messages = planImportMessages(envelope, "imp_plan", rows);
    expect(messages.map((message) => message.rows.length)).toEqual([
      50, 50, 20,
    ]);
    expect(messages.map((message) => message.batchNumber)).toEqual([1, 2, 3]);
    expect(messages.flatMap((message) => message.rows)).toEqual(rows);
    for (const message of messages) {
      expect(message.envelope).toEqual({
        orgId: ORG_A,
        userId: USER_A,
        requestId: "req-plan",
      });
      expect(message.importId).toBe("imp_plan");
    }
  });

  it("splits an oversized batch so no queue message exceeds the size limit", () => {
    const envelope = tenantEnvelope(memberA, "req-size");
    const long = "x".repeat(900);
    const rows = Array.from({ length: 50 }, (_, index) => ({
      row_number: index + 2,
      customer_email: long,
      product_name: long,
      quantity: long,
      ordered_at: long,
    }));

    const messages = planImportMessages(envelope, "imp_big", rows);
    expect(messages.length).toBeGreaterThan(1);
    expect(messages.flatMap((message) => message.rows)).toEqual(rows);
    const encoder = new TextEncoder();
    for (const message of messages) {
      expect(message.rows.length).toBeLessThanOrEqual(IMPORT_BATCH_SIZE);
      expect(encoder.encode(JSON.stringify(message)).length).toBeLessThanOrEqual(
        110_000,
      );
    }
  });
});

describe("import tool metadata and write limit", () => {
  it("sets the right annotations on the import tools", async () => {
    const response = await callMcp(
      handlerFor(makeTenant("annotations")),
      "tools/list",
      {},
      1,
    );
    expect(response.error).toBeUndefined();

    const tools = response.result?.tools ?? [];
    const bulk = tools.find((tool) => tool.name === "bulk_import_orders");
    expect(bulk, "tools/list is missing bulk_import_orders").toBeDefined();
    expect(bulk?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    });

    const status = tools.find((tool) => tool.name === "get_import_status");
    expect(status, "tools/list is missing get_import_status").toBeDefined();
    expect(status?.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
  });

  it("returns a clear validation error for a bad CSV without queueing anything", async () => {
    const fake = fakeQueue();
    const response = await callTool(
      handlerFor(makeTenant("bad-csv"), fake.queue),
      "bulk_import_orders",
      { csv: "email,product,quantity,date\nbuyer@example.com,Widget,1,\n" },
    );
    expect(response.result?.isError).toBe(true);
    expect(toolText(response)).toMatch(/header/i);
    expect(fake.messages).toHaveLength(0);
  });

  it("checks the per-user write limit before starting an import", async () => {
    const tenant = makeTenant("import-rate-limit");
    const handler = handlerFor(tenant);
    for (let index = 0; index < 20; index += 1) {
      const added = await callTool(handler, "add_to_draft", {
        items: [{ product_name: "Rice 25kg", quantity: 1 }],
      });
      expect(added.result?.isError, toolText(added)).not.toBe(true);
    }

    const fake = fakeQueue();
    const response = await callTool(
      handlerFor(tenant, fake.queue),
      "bulk_import_orders",
      {
        csv: `${HEADER}\nbuyer@imports-a.example,Import Widget,1,\n`,
      },
    );
    expect(response.result?.isError).toBe(true);
    expect(toolText(response)).toMatch(/rate limit/i);
    expect(fake.messages).toHaveLength(0);
  });
});

// --------------------------- database integration ---------------------------

const hasDatabase = Boolean(env.DATABASE_URL);

type OrderRow = {
  order_id: string;
  import_id: string | null;
  import_row: number | null;
  ordered_at: unknown;
  product: string;
  quantity: number;
  unit_price: string;
};

// pg parses a SQL date into a Date at local midnight. Read its local date
// parts so a timezone east of UTC does not move the day back.
function isoDate(value: unknown): string {
  if (value instanceof Date) {
    const year = value.getFullYear();
    const month = String(value.getMonth() + 1).padStart(2, "0");
    const day = String(value.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
  }
  return String(value).slice(0, 10);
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
    await client.query("delete from import_rows where org_id = $1", [
      tenant.orgId,
    ]);
    await client.query("delete from imports where org_id = $1", [
      tenant.orgId,
    ]);
    await client.query("delete from order_items where org_id = $1", [
      tenant.orgId,
    ]);
    await client.query("delete from orders where org_id = $1", [tenant.orgId]);
  });
}

async function seedCatalog(
  tenant: Tenant,
  customerEmail: string,
  productName: string,
  listPrice: number,
): Promise<void> {
  await forTenant(tenant, async (client) => {
    await client.query(
      "insert into customers (org_id, name, email, city) values ($1, $2, $3, $4) on conflict (org_id, email) do nothing",
      [tenant.orgId, `Buyer for ${tenant.orgId}`, customerEmail, "Karachi"],
    );
    const category = await client.query<{ category_id: string }>(
      `insert into categories (org_id, name) values ($1, $2)
       on conflict (org_id, name) do update set name = excluded.name
       returning category_id`,
      [tenant.orgId, "Import Category"],
    );
    await client.query(
      `insert into products (org_id, category_id, name, list_price)
       values ($1, $2, $3, $4)
       on conflict (org_id, name) do nothing`,
      [tenant.orgId, category.rows[0]!.category_id, productName, listPrice],
    );
  });
}

async function ordersFor(tenant: Tenant): Promise<OrderRow[]> {
  return forTenant(tenant, async (client) => {
    const result = await client.query<OrderRow>(
      `select o.order_id, o.import_id, o.import_row, o.ordered_at,
              p.name as product, oi.quantity, oi.unit_price
       from orders o
       join order_items oi on oi.org_id = o.org_id and oi.order_id = o.order_id
       join products p on p.org_id = oi.org_id and p.product_id = oi.product_id
       where o.org_id = $1
       order by o.import_row nulls last, o.order_id`,
      [tenant.orgId],
    );
    return result.rows;
  });
}

describe.skipIf(!hasDatabase)(
  "order import tools and consumers against a real database",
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

      await seedCatalog(
        memberA,
        "buyer@imports-a.example",
        "Import Widget",
        1500,
      );
      await seedCatalog(memberB, "buyer@imports-b.example", "Widget B", 999);
    }, 60_000);

    beforeEach(async () => {
      await seedMember(USER_A, ORG_A, "member");
      await seedMember(USER_A2, ORG_A, "member");
      await seedMember(USER_B, ORG_B, "member");
      await clearOrgData(memberA);
      await clearOrgData(memberB);
      // Each of these opens Neon connections from the Workers test runtime,
      // which can take longer than the 10s default hook timeout.
    }, 120_000);

    it("queues CSV batches, imports valid rows, records failed rows and reports status", async () => {
      const csv = [
        HEADER,
        "Buyer@Imports-A.example,Import Widget,2,2026-12-01",
        "missing@imports-a.example,Import Widget,1,2026-12-02",
        "buyer@imports-a.example,Missing Product,1,2026-12-02",
        "buyer@imports-a.example,Import Widget,0,2026-12-02",
        "buyer@imports-a.example,Import Widget,1,2026-02-30",
        "buyer@imports-a.example,Import Widget,3,",
      ].join("\n");

      const { content, fake } = await startImport(memberA, csv);
      expect(content.import_id).toMatch(/^imp_/);
      expect(content.status).toBe("queued");
      expect(content.total_rows).toBe(6);
      expect(content.batches).toBe(1);
      expect(content.message).toContain("get_import_status");
      expect(fake.messages).toHaveLength(1);

      const message = fake.messages[0]!;
      expect(message.envelope.orgId).toBe(ORG_A);
      expect(message.envelope.userId).toBe(USER_A);
      expect(message.envelope.requestId.length).toBeGreaterThan(0);
      expect(message.importId).toBe(content.import_id);
      expect(message.batchNumber).toBe(1);
      expect(message.rows.map((row) => row.row_number)).toEqual([
        2, 3, 4, 5, 6, 7,
      ]);

      const queued = await readStatus(memberA, content.import_id);
      expect(queued.status).toBe("queued");
      expect(queued.rows_done).toBe(0);
      expect(queued.rows_failed).toBe(0);
      expect(queued.remaining_rows).toBe(6);
      expect(queued.finished).toBe(false);

      const result = await runQueue(ORDER_IMPORTS_QUEUE, fake.messages);
      expect(result.explicitAcks).toContain("msg-1");
      expect(result.retryMessages).toEqual([]);

      const today = new Date().toISOString().slice(0, 10);
      const status = await readStatus(memberA, content.import_id);
      expect(status.status).toBe("completed");
      expect(status.rows_done).toBe(2);
      expect(status.rows_failed).toBe(4);
      expect(status.remaining_rows).toBe(0);
      expect(status.finished).toBe(true);
      expect(status.failed_rows_truncated).toBe(false);
      expect(status.failed_rows.map((row) => row.row_number)).toEqual([
        3, 4, 5, 6,
      ]);
      expect(status.failed_rows[0]?.reason).toMatch(/No customer with the email/);
      expect(status.failed_rows[1]?.reason).toMatch(/No product named/);
      expect(status.failed_rows[2]?.reason).toMatch(/quantity/i);
      expect(status.failed_rows[3]?.reason).toMatch(/order date/i);
      expect(status.message).toContain("2 of 6 row(s) imported, 4 failed");

      const orders = await ordersFor(memberA);
      expect(orders).toHaveLength(2);
      expect(orders[0]).toMatchObject({
        import_id: content.import_id,
        import_row: 2,
        product: "Import Widget",
        quantity: 2,
        unit_price: "1500.00",
      });
      expect(isoDate(orders[0]?.ordered_at)).toBe("2026-12-01");
      expect(orders[1]).toMatchObject({
        import_id: content.import_id,
        import_row: 7,
        product: "Import Widget",
        quantity: 3,
        unit_price: "1500.00",
      });
      expect(isoDate(orders[1]?.ordered_at)).toBe(today);
      expect(orders[0]?.order_id).not.toBe(orders[1]?.order_id);

      // At-least-once delivery: the same batch arrives again. Every row is
      // already recorded, so no second order is written and the counts hold.
      const duplicate = await runQueue(ORDER_IMPORTS_QUEUE, fake.messages);
      expect(duplicate.explicitAcks).toContain("msg-1");
      expect(duplicate.retryMessages).toEqual([]);
      const afterDuplicate = await readStatus(memberA, content.import_id);
      expect(afterDuplicate.rows_done).toBe(2);
      expect(afterDuplicate.rows_failed).toBe(4);
      expect(await ordersFor(memberA)).toHaveLength(2);
    }, 90_000);

    it("marks the import failed when the queue cannot be reached", async () => {
      const fake = fakeQueue({ fail: true });
      const response = await callTool(
        handlerFor(memberA, fake.queue),
        "bulk_import_orders",
        {
          csv: `${HEADER}\nbuyer@imports-a.example,Import Widget,1,\n`,
        },
      );
      expect(response.result?.isError).toBe(true);
      expect(toolText(response)).toContain("Could not queue the import");
      expect(toolText(response)).toContain("queue unavailable");

      const stored = await forTenant(memberA, async (client) => {
        const result = await client.query<{
          status: string;
          status_reason: string | null;
          total_rows: number;
        }>(
          "select status, status_reason, total_rows from imports where org_id = $1 order by created_at desc limit 1",
          [ORG_A],
        );
        return result.rows[0];
      });
      expect(stored?.status).toBe("failed");
      expect(stored?.total_rows).toBe(1);
      expect(stored?.status_reason).toMatch(/Could not queue the import/);
      expect(await ordersFor(memberA)).toHaveLength(0);
    });

    it("keeps imports private to the user and company that started them", async () => {
      const { content, fake } = await startImport(
        memberA,
        `${HEADER}\nbuyer@imports-a.example,Import Widget,1,\n`,
      );
      const original = fake.messages[0]!;

      const sameCompanyOtherUser = await callTool(
        handlerFor(secondMemberA),
        "get_import_status",
        { import_id: content.import_id },
      );
      expect(sameCompanyOtherUser.result?.isError).toBe(true);
      expect(toolText(sameCompanyOtherUser)).toMatch(/No import found/);

      const otherCompany = await callTool(
        handlerFor(memberB),
        "get_import_status",
        { import_id: content.import_id },
      );
      expect(otherCompany.result?.isError).toBe(true);
      expect(toolText(otherCompany)).toMatch(/No import found/);

      // A message whose envelope names another company cannot touch company
      // A's import, even with its real import ID and rows.
      const wrongCompany = await runQueue(ORDER_IMPORTS_QUEUE, [
        {
          ...original,
          envelope: { ...original.envelope, orgId: ORG_B, userId: USER_B },
        },
      ]);
      expect(wrongCompany.explicitAcks).toContain("msg-1");
      expect(wrongCompany.retryMessages).toEqual([]);

      // Nor can another user in the same company consume user A's import.
      const wrongUser = await runQueue(ORDER_IMPORTS_QUEUE, [
        {
          ...original,
          envelope: { ...original.envelope, userId: USER_A2 },
        },
      ]);
      expect(wrongUser.explicitAcks).toContain("msg-1");
      expect(wrongUser.retryMessages).toEqual([]);

      expect(await ordersFor(memberA)).toHaveLength(0);
      expect(await ordersFor(memberB)).toHaveLength(0);
      const stillQueued = await readStatus(memberA, content.import_id);
      expect(stillQueued.status).toBe("queued");
      expect(stillQueued.rows_done).toBe(0);
    });

    it("refuses the remaining rows when the user is removed mid-import", async () => {
      const { content, fake } = await startImport(
        memberA,
        `${HEADER}\nbuyer@imports-a.example,Import Widget,1,2026-12-01\nbuyer@imports-a.example,Import Widget,2,2026-12-02\n`,
      );
      const [first, second] = splitMessage(fake.messages[0]!);

      await runQueue(ORDER_IMPORTS_QUEUE, [first]);
      const midway = await readStatus(memberA, content.import_id);
      expect(midway.status).toBe("processing");
      expect(midway.rows_done).toBe(1);
      expect(midway.finished).toBe(false);

      await removeMember(USER_A, ORG_A);

      const refusedBatch = await runQueue(ORDER_IMPORTS_QUEUE, [second]);
      expect(refusedBatch.explicitAcks).toContain("msg-1");
      expect(refusedBatch.retryMessages).toEqual([]);

      const refused = await readStatus(memberA, content.import_id);
      expect(refused.status).toBe("refused");
      expect(refused.finished).toBe(true);
      expect(refused.rows_done).toBe(1);
      expect(refused.rows_failed).toBe(0);
      expect(refused.remaining_rows).toBe(1);
      expect(refused.status_reason).toMatch(/no longer a member/);
      expect(refused.message).toContain("refused");
      expect(await ordersFor(memberA)).toHaveLength(1);
    });

    it("refuses the remaining rows when the user is demoted mid-import", async () => {
      const { content, fake } = await startImport(
        memberA,
        `${HEADER}\nbuyer@imports-a.example,Import Widget,1,2026-12-01\nbuyer@imports-a.example,Import Widget,2,2026-12-02\n`,
      );
      const [first, second] = splitMessage(fake.messages[0]!);

      await runQueue(ORDER_IMPORTS_QUEUE, [first]);
      await setMemberRole(USER_A, ORG_A, "viewer");

      const refusedBatch = await runQueue(ORDER_IMPORTS_QUEUE, [second]);
      expect(refusedBatch.explicitAcks).toContain("msg-1");
      expect(refusedBatch.retryMessages).toEqual([]);

      const refused = await readStatus(memberA, content.import_id);
      expect(refused.status).toBe("refused");
      expect(refused.finished).toBe(true);
      expect(refused.rows_done).toBe(1);
      expect(refused.remaining_rows).toBe(1);
      expect(refused.status_reason).toMatch(/role "viewer"/);
      expect(refused.status_reason).toMatch(/may not import orders/);
      expect(await ordersFor(memberA)).toHaveLength(1);
    });

    it("finishes an import whose messages reach the dead-letter queue", async () => {
      const { content, fake } = await startImport(
        memberA,
        `${HEADER}\nbuyer@imports-a.example,Import Widget,1,2026-12-01\nbuyer@imports-a.example,Import Widget,2,2026-12-02\n`,
      );

      const deadLettered = await runQueue(ORDER_IMPORTS_DLQ, fake.messages);
      expect(deadLettered.explicitAcks).toContain("msg-1");
      expect(deadLettered.retryMessages).toEqual([]);

      const status = await readStatus(memberA, content.import_id);
      expect(status.status).toBe("completed");
      expect(status.finished).toBe(true);
      expect(status.rows_done).toBe(0);
      expect(status.rows_failed).toBe(2);
      expect(status.failed_rows).toHaveLength(2);
      expect(status.failed_rows[0]?.reason).toMatch(/ran out of retries/);
      expect(status.message).toContain("0 of 2 row(s) imported, 2 failed");
      expect(await ordersFor(memberA)).toHaveLength(0);
    });

    it("summarizes failures when more than ten rows fail", async () => {
      const rows = Array.from(
        { length: 15 },
        () => "not-an-email,Import Widget,1,",
      );
      const { content, fake } = await startImport(
        memberA,
        `${HEADER}\n${rows.join("\n")}`,
      );

      await runQueue(ORDER_IMPORTS_QUEUE, fake.messages);
      const status = await readStatus(memberA, content.import_id);
      expect(status.status).toBe("completed");
      expect(status.rows_done).toBe(0);
      expect(status.rows_failed).toBe(15);
      expect(status.failed_rows).toHaveLength(10);
      expect(status.failed_rows_truncated).toBe(true);
      expect(status.failed_reasons).toEqual([
        {
          reason: 'The customer email "not-an-email" is not valid.',
          count: 15,
        },
      ]);
      expect(status.message).toContain("Top reasons");
      expect(status.message).toContain('15 x "The customer email');
      expect(JSON.stringify(status).length).toBeLessThan(4000);
      expect(await ordersFor(memberA)).toHaveLength(0);
    }, 60_000);

    it("acknowledges malformed messages without retrying them", async () => {
      const result = await runQueue(ORDER_IMPORTS_QUEUE, [
        { not: "an import message" },
      ]);
      expect(result.explicitAcks).toContain("msg-1");
      expect(result.retryMessages).toEqual([]);
    });

    it("retries a message when the company's database cannot be reached", async () => {
      const retryOrg = "imports-retry-org";
      await env.AUTH_DB.prepare(
        "INSERT OR REPLACE INTO tenants (org_id, tier, database_name) VALUES (?1, 'dedicated', ?2)",
      )
        .bind(retryOrg, "learn_mcp_step_17_enterprise")
        .run();

      // A dedicated-tier company needs HYPERDRIVE_ENTERPRISE, which this
      // step omits. That is an infrastructure failure, so the message is
      // retried rather than losing the import's rows.
      const body = {
        envelope: {
          orgId: retryOrg,
          userId: "imports-retry-user",
          requestId: "req-retry",
        },
        importId: "imp_retry",
        batchNumber: 1,
        rows: [
          {
            row_number: 2,
            customer_email: "buyer@imports-a.example",
            product_name: "Import Widget",
            quantity: "1",
            ordered_at: "",
          },
        ],
      };

      const result = await runQueue(ORDER_IMPORTS_QUEUE, [body]);
      expect(result.explicitAcks).not.toContain("msg-1");
      expect(result.retryMessages.map((item) => item.msgId)).toContain("msg-1");
    });
  },
);
