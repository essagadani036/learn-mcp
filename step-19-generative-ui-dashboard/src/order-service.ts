import type { Client } from "pg";
import { forTenant } from "./db";
import { recordOrderEvents } from "./events";
import {
  findCustomerByEmail,
  findOrderByDraft,
  findProductByName,
  insertOrder,
  insertOrderItem,
  insertOrderWithDraft,
  nextOrderId,
  readOrder,
  type CreateOrderInput,
} from "./orders";
import type { Tenant } from "./tenant";

type Row = Record<string, unknown>;

/** A validation failure whose message is safe to show the model. */
export class OrderInputError extends Error {}

export type OrderLine = {
  product: string;
  quantity: number;
  unit_price: string;
  line_total: string;
};

export type OrderResult = {
  order_id: string;
  ordered_at: string;
  customer: string;
  email: string;
  lines: OrderLine[];
  total: string;
};

export type CreateOrderResult = {
  order: OrderResult;
  alreadySubmitted: boolean;
  /** Event IDs written to the outbox in the same transaction, for the queue. */
  eventIds: string[];
};

function toDateString(value: unknown): string {
  if (value instanceof Date) {
    // pg returns a `date` column as a Date at local midnight, so read the
    // local date parts; toISOString() would shift the day in time zones east
    // of UTC (for example 2026-12-01 becoming 2026-11-30).
    const year = value.getFullYear();
    const month = String(value.getMonth() + 1).padStart(2, "0");
    const day = String(value.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
  }
  return String(value).slice(0, 10);
}

async function readOrderResult(
  client: Client,
  tenant: Tenant,
  orderId: string,
  email: string,
): Promise<OrderResult> {
  const rows = (await client.query(readOrder, [tenant.orgId, orderId]))
    .rows as Row[];
  if (rows.length === 0) {
    throw new Error(`Order ${orderId} was saved but could not be read back.`);
  }

  const lines = rows.map((row) => ({
    product: String(row.product),
    quantity: Number(row.quantity),
    unit_price: String(row.unit_price),
    line_total: String(row.line_total),
  }));

  const total = lines
    .reduce((sum, line) => sum + Number(line.line_total), 0)
    .toFixed(2);

  return {
    order_id: orderId,
    ordered_at: toDateString(rows[0]?.ordered_at),
    customer: String(rows[0]?.customer),
    email,
    lines,
    total,
  };
}

/**
 * Creates an order for the caller's company in one transaction, using the
 * tenant-scoped connection so row-level security applies.
 *
 * When `draftId` is given, the order is idempotent per draft: the unique
 * (org_id, draft_id) index means a retry after a network error finds the
 * already-saved order instead of inserting a second one.
 */
export async function createOrderForTenant(
  tenant: Tenant,
  input: CreateOrderInput,
  options: { draftId?: string } = {},
): Promise<CreateOrderResult> {
  const orderedAt = input.ordered_at ?? new Date().toISOString().slice(0, 10);

  return forTenant(tenant, async (client) => {
    if (options.draftId !== undefined) {
      const existing = await client.query<{ order_id: string }>(
        findOrderByDraft,
        [tenant.orgId, options.draftId],
      );
      const existingId = existing.rows[0]?.order_id;
      if (existingId !== undefined) {
        return {
          order: await readOrderResult(
            client,
            tenant,
            existingId,
            input.customer_email,
          ),
          alreadySubmitted: true,
          eventIds: [],
        };
      }
    }

    const customer = (
      await client.query<{ customer_id: number; name: string }>(
        findCustomerByEmail,
        [tenant.orgId, input.customer_email],
      )
    ).rows[0];

    if (!customer) {
      // Throwing rolls the transaction back, so a half-made order is never
      // committed.
      throw new OrderInputError(
        `No customer with the email "${input.customer_email}" in your company. Check the email, or ask the user for the right one.`,
      );
    }

    // Merge repeated product names and check every product first.
    const wanted = new Map<string, number>();
    for (const item of input.items) {
      wanted.set(
        item.product_name.toLowerCase(),
        (wanted.get(item.product_name.toLowerCase()) ?? 0) + item.quantity,
      );
    }

    const products: Array<{
      product: { product_id: number; name: string; list_price: string };
      quantity: number;
    }> = [];

    for (const [name, quantity] of wanted) {
      const product = (
        await client.query<{
          product_id: number;
          name: string;
          list_price: string;
        }>(findProductByName, [tenant.orgId, name])
      ).rows[0];

      if (!product) {
        throw new OrderInputError(
          `No product named "${name}" in your company. Use the exact name from describe_schema or list_orders.`,
        );
      }

      products.push({ product, quantity });
    }

    const orderId = (
      await client.query<{ order_id: string }>(nextOrderId, [tenant.orgId])
    ).rows[0]?.order_id;
    if (!orderId) throw new Error("Could not allocate an order ID.");

    if (options.draftId === undefined) {
      await client.query(insertOrder, [
        tenant.orgId,
        orderId,
        customer.customer_id,
        orderedAt,
      ]);
    } else {
      const inserted = await client.query<{ order_id: string }>(
        insertOrderWithDraft,
        [
          tenant.orgId,
          orderId,
          customer.customer_id,
          orderedAt,
          options.draftId,
        ],
      );

      if (inserted.rows.length === 0) {
        // Another submit for the same draft won the race while this one was
        // validating. Read the order it saved; never create a second one.
        const existing = await client.query<{ order_id: string }>(
          findOrderByDraft,
          [tenant.orgId, options.draftId],
        );
        const existingId = existing.rows[0]?.order_id;
        if (existingId === undefined) {
          throw new Error("The draft order could not be saved or found.");
        }
        return {
          order: await readOrderResult(
            client,
            tenant,
            existingId,
            input.customer_email,
          ),
          alreadySubmitted: true,
          eventIds: [],
        };
      }
    }

    for (const { product, quantity } of products) {
      await client.query(insertOrderItem, [
        tenant.orgId,
        orderId,
        product.product_id,
        quantity,
        product.list_price,
      ]);
    }

    const order = await readOrderResult(
      client,
      tenant,
      orderId,
      input.customer_email,
    );

    // The outbox rows are written in this same transaction: they commit with
    // the order or roll back with it.
    const events = await recordOrderEvents(client, tenant, order);

    return {
      order,
      alreadySubmitted: false,
      eventIds: events.map((event) => event.event_id),
    };
  });
}
