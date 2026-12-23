import { env } from "cloudflare:workers";
import {
  createExecutionContext,
  createMessageBatch,
  getQueueResult,
  runInDurableObject,
} from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import authMigrationSql from "../migrations/0001_auth.sql?raw";
import tenantsMigrationSql from "../migrations/0002_tenants.sql?raw";
import { forTenant } from "../src/db";
import worker from "../src/index";
import {
  EVENTS_QUEUE,
  EVENT_NAMES,
  checkWebhookUrl,
  eventPrincipal,
  eventsQueueMessageSchema,
  orderCreatedPayload,
  parseEventPrincipal,
  salesThresholdPayload,
  type EventsQueuePayload,
  type EventsQueueProducer,
} from "../src/events";
import { mcpFetch, type McpRequestHandler } from "../src/mcp";
import { tenantEnvelope, type Tenant } from "../src/tenant";
import {
  EVENT_INBOX_KEY,
  EVENT_SUBSCRIPTIONS_KEY,
  THRESHOLD_SENT_KEY,
  userStateFor,
} from "../src/user-state";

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

function callTool(
  handler: McpRequestHandler,
  name: string,
  args: Record<string, unknown>,
  id = 1,
): Promise<JsonRpcResponse> {
  return callMcp(handler, "tools/call", { name, arguments: args }, id, name);
}

function toolText(response: JsonRpcResponse): string {
  return response.result?.content?.[0]?.text ?? "";
}

function makeTenant(name: string): Tenant {
  return {
    userId: `events-test-user-${name}`,
    orgId: `events-test-org-${name}`,
    role: "member",
    tier: "shared",
  };
}

type FakeEventsQueue = {
  queue: EventsQueueProducer;
  messages: EventsQueuePayload[];
};

function fakeEventsQueue(): FakeEventsQueue {
  const messages: EventsQueuePayload[] = [];
  return {
    messages,
    queue: {
      async sendBatch(batch) {
        messages.push(...batch.map((item) => item.body));
        return { success: true };
      },
    },
  };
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

// ------------------------------ unit tests --------------------------------

describe("event payloads", () => {
  it("carry IDs, totals and a name, never a full record", () => {
    expect(
      orderCreatedPayload.safeParse({
        order_id: "ORD-00001",
        total: "4500.00",
        customer_name: "Karachi Foods",
      }).success,
    ).toBe(true);

    // The full customer record from the practice question: email, phone,
    // address and payment notes are refused.
    expect(
      orderCreatedPayload.safeParse({
        order_id: "ORD-00001",
        total: "4500.00",
        customer_name: "Karachi Foods",
        email: "buyer@karachi-foods.example",
        phone: "+92 300 0000000",
        address: "Saddar, Karachi",
        payment_notes: "pays late",
      }).success,
    ).toBe(false);

    // A payload without its required fields is refused too.
    expect(orderCreatedPayload.safeParse({ order_id: "ORD-1" }).success).toBe(
      false,
    );
    expect(
      orderCreatedPayload.safeParse({
        order_id: "ORD-1",
        total: "not money",
        customer_name: "Karachi Foods",
      }).success,
    ).toBe(false);
  });

  it("keep the threshold event small and per month", () => {
    expect(
      salesThresholdPayload.safeParse({
        month: "2026-12",
        total: "51000.00",
        threshold: "50000.00",
      }).success,
    ).toBe(true);
    expect(
      salesThresholdPayload.safeParse({
        month: "December",
        total: "51000.00",
        threshold: "50000.00",
      }).success,
    ).toBe(false);
  });
});

describe("webhook URLs", () => {
  it("accepts a public https URL", () => {
    const checked = checkWebhookUrl("https://hooks.example.com/stockroom");
    expect(checked.ok).toBe(true);
  });

  it("refuses http, private hosts and credentials", () => {
    for (const url of [
      "http://hooks.example.com/stockroom",
      "https://localhost/hook",
      "https://127.0.0.1/hook",
      "https://10.0.0.7/hook",
      "https://192.168.1.20/hook",
      "https://172.20.0.5/hook",
      "https://169.254.169.254/latest/meta-data",
      "https://[::1]/hook",
      "https://user:secret@hooks.example.com/hook",
      "not a url",
    ]) {
      expect(checkWebhookUrl(url), url).toMatchObject({ ok: false });
    }
  });
});

describe("event principal and queue messages", () => {
  it("round-trips the company and user, and refuses anything else", () => {
    const tenant = makeTenant("principal");
    const principal = eventPrincipal(tenant);
    expect(parseEventPrincipal(principal)).toEqual({
      orgId: tenant.orgId,
      userId: tenant.userId,
    });
    expect(parseEventPrincipal(null)).toBeNull();
    expect(parseEventPrincipal("not json")).toBeNull();
    expect(parseEventPrincipal(JSON.stringify(["only-one"]))).toBeNull();
  });

  it("validates the whole queue message shape", () => {
    const envelope = tenantEnvelope(makeTenant("queue"), "req-1");
    const eventId = crypto.randomUUID();

    expect(
      eventsQueueMessageSchema.safeParse({ envelope, eventIds: [eventId] })
        .success,
    ).toBe(true);
    expect(
      eventsQueueMessageSchema.safeParse({ envelope, eventIds: [] }).success,
    ).toBe(false);
    expect(
      eventsQueueMessageSchema.safeParse({ envelope, eventIds: ["nope"] })
        .success,
    ).toBe(false);
    expect(
      eventsQueueMessageSchema.safeParse({ eventIds: [eventId] }).success,
    ).toBe(false);
  });

  it("acknowledges a malformed event message without retrying it", async () => {
    const result = await runQueue(EVENTS_QUEUE, [{ not: "an event message" }]);
    expect(result.explicitAcks).toContain("msg-1");
    expect(result.retryMessages).toEqual([]);
  });
});

describe("the user's event inbox", () => {
  it("stores a subscribed event once, however often it is delivered", async () => {
    const tenant = makeTenant("inbox-dedupe");
    const stub = userStateFor(tenant);
    await stub.setEventSubscription("order.created", true);

    const event = {
      event_id: crypto.randomUUID(),
      event_name: "order.created",
      payload: { order_id: "ORD-1", total: "10.00", customer_name: "A" },
      occurred_at: new Date().toISOString(),
    };

    expect(await stub.deliverEvent(event)).toBe("stored");
    // The same event ID again (a queue retry): nothing is stored twice.
    expect(await stub.deliverEvent(event)).toBe("duplicate");
    expect((await stub.recentEvents(10)).map((item) => item.event_id)).toEqual(
      [event.event_id],
    );

    // An event the user never subscribed to is not stored.
    expect(
      await stub.deliverEvent({
        ...event,
        event_id: crypto.randomUUID(),
        event_name: "sales.threshold_reached",
      }),
    ).toBe("not-subscribed");
  });

  it("keeps subscriptions per user and unsubscribes cleanly", async () => {
    const tenant = makeTenant("subscriptions");
    const stub = userStateFor(tenant);

    expect(await stub.eventSubscriptions()).toEqual([]);
    await stub.setEventSubscription("order.created", true);
    await stub.setEventSubscription("sales.threshold_reached", true);
    await stub.setEventSubscription("order.created", true);
    expect(await stub.eventSubscriptions()).toEqual([
      "order.created",
      "sales.threshold_reached",
    ]);
    await stub.setEventSubscription("order.created", false);
    expect(await stub.eventSubscriptions()).toEqual(["sales.threshold_reached"]);
  });

  it("caps the inbox at its limit", async () => {
    const tenant = makeTenant("inbox-cap");
    const stub = userStateFor(tenant);
    await stub.setEventSubscription("order.created", true);

    for (let index = 0; index < 60; index += 1) {
      expect(
        await stub.deliverEvent({
          event_id: crypto.randomUUID(),
          event_name: "order.created",
          payload: { index },
          occurred_at: new Date().toISOString(),
        }),
      ).toBe("stored");
    }

    const inbox = await stub.recentEvents(100);
    expect(inbox).toHaveLength(50);
    // Newest first.
    expect(inbox[0]?.payload).toEqual({ index: 59 });
  });

  it("marks a month's threshold as sent only once", async () => {
    const tenant = makeTenant("threshold-mark");
    const stub = userStateFor(tenant);

    expect(await stub.markThresholdSent("2026-12", "event-1")).toBe(true);
    expect(await stub.markThresholdSent("2026-12", "event-1")).toBe(false);
    expect(await stub.markThresholdSent("2026-12", "event-2")).toBe(false);
    expect(await stub.markThresholdSent("2027-01", "event-3")).toBe(true);
  });
});

describe("list_recent_events tool metadata", () => {
  it("is registered with read-only annotations", async () => {
    const response = await callMcp(
      mcpFetch(makeTenant("metadata")),
      "tools/list",
      {},
      1,
    );
    expect(response.error).toBeUndefined();

    const tools = response.result?.tools ?? [];
    const recent = tools.find((tool) => tool.name === "list_recent_events");
    expect(recent, "tools/list is missing list_recent_events").toBeDefined();
    expect(recent?.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });

    const inbox = tools.find((tool) => tool.name === "list_my_event_inbox");
    expect(inbox, "tools/list is missing list_my_event_inbox").toBeDefined();
    expect(EVENT_NAMES).toEqual(["order.created", "sales.threshold_reached"]);
  });
});

// --------------------------- database integration ---------------------------

const hasDatabase = Boolean(env.DATABASE_URL);

const ORG_A = "events-org-a";
const ORG_B = "events-org-b";
const USER_A = "events-user-a";
const USER_B = "events-user-b";

const memberA: Tenant = {
  userId: USER_A,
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
      [tenant.orgId, "Event Category"],
    );
    await client.query(
      `insert into products (org_id, category_id, name, list_price)
       values ($1, $2, $3, $4)
       on conflict (org_id, name) do nothing`,
      [tenant.orgId, category.rows[0]!.category_id, productName, listPrice],
    );
  });
}

async function clearOrgData(tenant: Tenant): Promise<void> {
  await forTenant(tenant, async (client) => {
    await client.query("delete from events_outbox where org_id = $1", [
      tenant.orgId,
    ]);
    await client.query("delete from order_items where org_id = $1", [
      tenant.orgId,
    ]);
    await client.query("delete from orders where org_id = $1", [tenant.orgId]);
    await client.query("delete from company_settings where org_id = $1", [
      tenant.orgId,
    ]);
  });
}

async function outboxFor(tenant: Tenant): Promise<
  Array<{
    event_id: string;
    event_name: string;
    payload: Record<string, unknown>;
    published_at: unknown;
  }>
> {
  return forTenant(tenant, async (client) => {
    const result = await client.query(
      `select event_id::text, event_name, payload, published_at
       from events_outbox
       where org_id = $1
       order by event_seq`,
      [tenant.orgId],
    );
    return result.rows as never;
  });
}

async function createTestOrder(
  tenant: Tenant,
  fake: FakeEventsQueue,
  productName: string,
  orderedAt = "2026-12-01",
): Promise<JsonRpcResponse> {
  return callTool(
    mcpFetch(tenant, { eventsQueue: fake.queue }),
    "create_order",
    {
      customer_email: `buyer@${tenant.orgId}.example`,
      ordered_at: orderedAt,
      items: [{ product_name: productName, quantity: 2 }],
    },
  );
}

describe.skipIf(!hasDatabase)(
  "events against a real database",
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

      await seedCatalog(memberA, `buyer@${ORG_A}.example`, "Event Widget", 1500);
      await seedCatalog(memberB, `buyer@${ORG_B}.example`, "Event Widget B", 900);
    }, 60_000);

    beforeEach(
      async () => {
        await seedMember(USER_A, ORG_A, "member");
        await seedMember(USER_B, ORG_B, "member");
        await clearOrgData(memberA);
        await clearOrgData(memberB);
        // Durable Object storage is shared between tests in one run, so reset
        // each test user's event state (inbox, subscriptions, threshold mark).
        for (const tenant of [memberA, memberB]) {
          await runInDurableObject(userStateFor(tenant), async (_instance, state) => {
            await state.storage.delete([
              EVENT_INBOX_KEY,
              EVENT_SUBSCRIPTIONS_KEY,
              THRESHOLD_SENT_KEY,
            ]);
          });
        }
      },
      120_000,
    );

    it("writes order.created in the order's transaction and queues it", async () => {
      const fake = fakeEventsQueue();
      const response = await createTestOrder(memberA, fake, "Event Widget");
      expect(response.result?.isError, toolText(response)).not.toBe(true);

      const outbox = await outboxFor(memberA);
      expect(outbox).toHaveLength(1);
      expect(outbox[0]?.event_name).toBe("order.created");
      expect(outbox[0]?.published_at).toBeNull();
      expect(outbox[0]?.payload).toMatchObject({
        order_id: expect.stringMatching(/^ORD-/),
        total: "3000.00",
        customer_name: `Buyer for ${ORG_A}`,
      });
      // No personal data in the payload.
      expect(JSON.stringify(outbox[0]?.payload)).not.toContain("@");
      expect(outbox[0]?.payload).not.toHaveProperty("email");

      expect(fake.messages).toHaveLength(1);
      expect(fake.messages[0]?.envelope).toMatchObject({
        orgId: ORG_A,
        userId: USER_A,
      });
      expect(fake.messages[0]?.eventIds).toEqual([outbox[0]?.event_id]);
    });

    it("writes no event when the order rolls back", async () => {
      const fake = fakeEventsQueue();
      const response = await callTool(
        mcpFetch(memberA, { eventsQueue: fake.queue }),
        "create_order",
        {
          customer_email: `buyer@${ORG_A}.example`,
          items: [{ product_name: "No Such Product", quantity: 1 }],
        },
      );
      expect(response.result?.isError).toBe(true);

      expect(await outboxFor(memberA)).toHaveLength(0);
      expect(fake.messages).toHaveLength(0);
    });

    it("sends one threshold event per month, however many orders cross it", async () => {
      await forTenant(memberA, async (client) => {
        await client.query(
          "insert into company_settings (org_id, currency, fiscal_year_start_month, sales_threshold) values ($1, 'PKR', 1, 1)",
          [ORG_A],
        );
      });

      const fake = fakeEventsQueue();
      const first = await createTestOrder(memberA, fake, "Event Widget");
      expect(first.result?.isError, toolText(first)).not.toBe(true);
      const second = await createTestOrder(memberA, fake, "Event Widget");
      expect(second.result?.isError, toolText(second)).not.toBe(true);

      const outbox = await outboxFor(memberA);
      const threshold = outbox.filter(
        (event) => event.event_name === "sales.threshold_reached",
      );
      expect(threshold).toHaveLength(1);
      expect(threshold[0]?.payload).toMatchObject({
        month: "2026-12",
        threshold: "1.00",
      });
      expect(Number(threshold[0]?.payload.total)).toBeGreaterThanOrEqual(1);
    });

    it("keeps each company's events private, in reads and in delivery", async () => {
      const fake = fakeEventsQueue();
      const created = await createTestOrder(memberA, fake, "Event Widget");
      expect(created.result?.isError, toolText(created)).not.toBe(true);
      const message = fake.messages[0]!;

      // Company A reads its own event.
      const mine = await callTool(
        mcpFetch(memberA),
        "list_recent_events",
        {},
      );
      expect(mine.result?.isError, toolText(mine)).not.toBe(true);
      const eventsA = (mine.result?.structuredContent?.events ?? []) as Array<{
        event_id: string;
        event_name: string;
      }>;
      expect(eventsA.map((event) => event.event_name)).toEqual([
        "order.created",
      ]);

      // Company B sees nothing, even though it is a valid company.
      const theirs = await callTool(
        mcpFetch(memberB),
        "list_recent_events",
        {},
      );
      expect(theirs.result?.isError, toolText(theirs)).not.toBe(true);
      expect(theirs.result?.structuredContent?.events).toEqual([]);

      // Subscribers of both companies are set up, then A's message is
      // delivered once with B's envelope: B's row-level security finds no
      // such event, so nothing is delivered anywhere.
      const inboxA = userStateFor(memberA);
      const inboxB = userStateFor(memberB);
      await inboxA.setEventSubscription("order.created", true);
      await inboxB.setEventSubscription("order.created", true);

      const wrongCompany = await runQueue(EVENTS_QUEUE, [
        {
          ...message,
          envelope: { ...message.envelope, orgId: ORG_B, userId: USER_B },
        },
      ]);
      expect(wrongCompany.explicitAcks).toContain("msg-1");
      expect(wrongCompany.retryMessages).toEqual([]);
      expect(await inboxA.recentEvents(10)).toEqual([]);
      expect(await inboxB.recentEvents(10)).toEqual([]);

      // The real message delivers to A's subscriber only.
      const delivered = await runQueue(EVENTS_QUEUE, [message]);
      expect(delivered.explicitAcks).toContain("msg-1");
      expect(delivered.retryMessages).toEqual([]);
      expect((await inboxA.recentEvents(10)).map((event) => event.event_id)).toEqual(
        [message.eventIds[0]],
      );
      expect(await inboxB.recentEvents(10)).toEqual([]);

      const afterDelivery = await outboxFor(memberA);
      expect(afterDelivery[0]?.published_at).not.toBeNull();
    });

    it("ignores a duplicate delivery", async () => {
      const fake = fakeEventsQueue();
      const created = await createTestOrder(memberA, fake, "Event Widget");
      expect(created.result?.isError, toolText(created)).not.toBe(true);
      await userStateFor(memberA).setEventSubscription("order.created", true);

      const message = fake.messages[0]!;
      await runQueue(EVENTS_QUEUE, [message]);
      const duplicate = await runQueue(EVENTS_QUEUE, [message]);
      expect(duplicate.explicitAcks).toContain("msg-1");
      expect(duplicate.retryMessages).toEqual([]);

      expect(await userStateFor(memberA).recentEvents(10)).toHaveLength(1);
    });

    it("never injects an event from a message alone", async () => {
      await userStateFor(memberA).setEventSubscription("order.created", true);

      const result = await runQueue(EVENTS_QUEUE, [
        {
          envelope: tenantEnvelope(memberA, "req-forged"),
          eventIds: [crypto.randomUUID()],
        },
      ]);
      expect(result.explicitAcks).toContain("msg-1");
      expect(await userStateFor(memberA).recentEvents(10)).toEqual([]);
    });
  },
  300_000,
);
