import { z } from "zod";

// Fixed SQL for the production tools. Every query below filters `org_id = $1`
// even though row-level security also enforces it: the explicit filter is
// defence in depth, and test/query-check.test.ts fails if one loses it.
//
// The model never writes SQL. It sends typed input, and these builders turn it
// into SQL text with parameters, never string-concatenated values.

export type SqlQuery = { text: string; values: unknown[] };

export const ORDER_LIMIT_DEFAULT = 20;
export const ORDER_LIMIT_MAX = 50;

// A YYYY-MM-DD date that also exists: the regex alone would accept 2025-02-30.
export const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Use a date like 2025-03-01.")
  .refine((value) => {
    const [year, month, day] = value.split("-").map(Number);
    const date = new Date(Date.UTC(year!, month! - 1, day));
    return (
      date.getUTCFullYear() === year &&
      date.getUTCMonth() === month! - 1 &&
      date.getUTCDate() === day
    );
  }, "That date does not exist.");

// ------------------------------- cursors ---------------------------------

type OrderCursor = { orderedAt: string; orderId: string };

export function encodeOrderCursor(cursor: OrderCursor): string {
  return btoa(JSON.stringify({ o: cursor.orderedAt, i: cursor.orderId }))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

export function decodeOrderCursor(cursor: string): OrderCursor | null {
  try {
    const padded = cursor.replaceAll("-", "+").replaceAll("_", "/");
    const parsed = JSON.parse(atob(padded)) as { o?: unknown; i?: unknown };
    if (
      typeof parsed.o === "string" &&
      /^\d{4}-\d{2}-\d{2}$/.test(parsed.o) &&
      typeof parsed.i === "string" &&
      parsed.i.length > 0 &&
      parsed.i.length <= 100
    ) {
      return { orderedAt: parsed.o, orderId: parsed.i };
    }
  } catch {
    // Fall through to null: a bad cursor is a recoverable input error.
  }
  return null;
}

// ------------------------------ list_orders ------------------------------

const LIST_ORDERS_BASE = `select o.order_id,
       o.ordered_at,
       cu.name as customer,
       cu.city,
       count(*)::int as items,
       sum(oi.quantity * oi.unit_price)::numeric(12, 2) as total
from orders o
join customers cu using (org_id, customer_id)
join order_items oi using (org_id, order_id)
join products p on p.org_id = oi.org_id and p.product_id = oi.product_id
where o.org_id = $1`;

export const listOrdersInput = z
  .object({
    from: isoDate
      .optional()
      .describe("Only orders on or after this date (YYYY-MM-DD)."),
    to: isoDate
      .optional()
      .describe("Only orders on or before this date (YYYY-MM-DD)."),
    customer: z
      .string()
      .min(1)
      .max(100)
      .optional()
      .describe("Match part of the customer's name or email."),
    product: z
      .string()
      .min(1)
      .max(100)
      .optional()
      .describe("Match part of a product name in the order."),
    limit: z
      .number()
      .int()
      .min(1)
      .max(ORDER_LIMIT_MAX)
      .default(ORDER_LIMIT_DEFAULT)
      .describe(`How many orders to return (1 to ${ORDER_LIMIT_MAX}).`),
    cursor: z
      .string()
      .min(1)
      .max(500)
      .optional()
      .describe("The nextCursor from a previous list_orders call."),
  })
  .strict();

export type ListOrdersInput = z.infer<typeof listOrdersInput>;

export function buildListOrdersQuery(
  orgId: string,
  input: ListOrdersInput,
): SqlQuery {
  const conditions: string[] = [];
  const values: unknown[] = [orgId];

  if (input.from !== undefined) {
    values.push(input.from);
    conditions.push(`o.ordered_at >= $${values.length}`);
  }
  if (input.to !== undefined) {
    values.push(input.to);
    conditions.push(`o.ordered_at <= $${values.length}`);
  }
  if (input.customer !== undefined) {
    values.push(`%${input.customer}%`);
    conditions.push(
      `(cu.name ilike $${values.length} or cu.email ilike $${values.length})`,
    );
  }
  if (input.product !== undefined) {
    values.push(`%${input.product}%`);
    conditions.push(`p.name ilike $${values.length}`);
  }
  if (input.cursor !== undefined) {
    const cursor = decodeOrderCursor(input.cursor);
    if (cursor === null) {
      throw new Error(
        "That cursor is not one list_orders returned. Leave it out for the first page.",
      );
    }
    values.push(cursor.orderedAt);
    const dateParam = values.length;
    values.push(cursor.orderId);
    const idParam = values.length;
    conditions.push(
      `(o.ordered_at, o.order_id) < ($${dateParam}, $${idParam})`,
    );
  }

  // One extra row tells the tool whether another page exists.
  values.push(input.limit + 1);
  const limitParam = values.length;

  const where =
    conditions.length === 0 ? "" : ` and ${conditions.join("\n  and ")}`;

  return {
    text: `${LIST_ORDERS_BASE}${where}
group by o.org_id, o.order_id, o.ordered_at, cu.name, cu.city
order by o.ordered_at desc, o.order_id desc
limit $${limitParam}`,
    values,
  };
}

// ---------------------------- get_sales_summary ---------------------------

export const summaryInput = z
  .object({
    group_by: z
      .enum(["month", "product", "customer"])
      .describe(
        "month: revenue per month. product: best products. customer: best customers.",
      ),
    from: isoDate
      .default("1900-01-01")
      .describe("Start of the date range (YYYY-MM-DD)."),
    to: isoDate
      .default("2999-12-31")
      .describe("End of the date range (YYYY-MM-DD)."),
  })
  .strict()
  .refine((value) => value.from <= value.to, {
    message: "The start date must be on or before the end date.",
    path: ["from"],
  });

export type SummaryInput = z.infer<typeof summaryInput>;

export function buildSummaryQuery(
  orgId: string,
  input: SummaryInput,
): SqlQuery {
  const values = [orgId, input.from, input.to];

  switch (input.group_by) {
    case "month":
      return {
        text: `select date_trunc('month', o.ordered_at)::date as month,
       sum(oi.quantity * oi.unit_price)::numeric(12, 2) as revenue,
       count(distinct o.order_id)::int as orders
from orders o
join order_items oi using (org_id, order_id)
where o.org_id = $1 and o.ordered_at between $2 and $3
group by 1
order by 1`,
        values,
      };
    case "product":
      return {
        text: `select p.name as product,
       sum(oi.quantity)::int as units,
       sum(oi.quantity * oi.unit_price)::numeric(12, 2) as revenue
from order_items oi
join orders o using (org_id, order_id)
join products p using (org_id, product_id)
where oi.org_id = $1 and o.ordered_at between $2 and $3
group by p.name
order by 3 desc
limit 20`,
        values,
      };
    case "customer":
      return {
        text: `select cu.name as customer,
       cu.email,
       count(distinct o.order_id)::int as orders,
       sum(oi.quantity * oi.unit_price)::numeric(12, 2) as revenue
from orders o
join customers cu using (org_id, customer_id)
join order_items oi using (org_id, order_id)
where o.org_id = $1 and o.ordered_at between $2 and $3
group by cu.name, cu.email
order by 4 desc
limit 20`,
        values,
      };
  }
}

// ------------------------------ dashboard KPIs ----------------------------

// One query for the KPI cards of the dashboard: the period's revenue, order
// count, units sold and number of customers. Average order value is derived
// from these in src/dashboard.ts, and the tenant filter is explicit.
export function buildTotalsQuery(
  orgId: string,
  input: { from: string; to: string },
): SqlQuery {
  return {
    text: `select coalesce(sum(oi.quantity * oi.unit_price), 0)::numeric(14, 2) as revenue,
       count(distinct o.order_id)::int as orders,
       coalesce(sum(oi.quantity), 0)::int as units,
       count(distinct o.customer_id)::int as customers
from orders o
join order_items oi using (org_id, order_id)
where o.org_id = $1 and o.ordered_at between $2 and $3`,
    values: [orgId, input.from, input.to],
  };
}

// ------------------------------ create_order -----------------------------

export const createOrderInput = z
  .object({
    customer_email: z
      .string()
      .trim()
      .email("Use the customer's email address, for example ali@karachi-foods.example.")
      .max(200)
      .describe("The customer's email. It must already exist in your company."),
    ordered_at: isoDate
      .optional()
      .describe("The order date (YYYY-MM-DD). Defaults to today."),
    items: z
      .array(
        z
          .object({
            product_name: z
              .string()
              .trim()
              .min(1, "A product name is required.")
              .max(100)
              .describe("The product's exact name."),
            quantity: z
              .number()
              .int("Use a whole number.")
              .min(1, "Order at least one unit.")
              .max(100, "Order at most 100 units of one product."),
          })
          .strict(),
      )
      .min(1, "Add at least one item.")
      .max(20, "An order can have at most 20 different products.")
      .describe("The products and quantities."),
  })
  .strict();

export type CreateOrderInput = z.infer<typeof createOrderInput>;

export const findCustomerByEmail = `select customer_id, name
from customers
where org_id = $1 and lower(email) = lower($2)`;

export const findProductByName = `select product_id, name, list_price
from products
where org_id = $1 and lower(name) = lower($2)`;

// Used by submit_draft to make a retry find the order an earlier attempt saved.
export const findOrderByDraft = `select order_id
from orders
where org_id = $1 and draft_id = $2`;

export const nextOrderId = `select 'ORD-' || lpad((
         coalesce(max(substring(order_id from '^ORD-([0-9]+)$')::int), 0) + 1
       )::text, 5, '0') as order_id
from orders
where org_id = $1`;

export const insertOrder = `insert into orders (org_id, order_id, customer_id, ordered_at)
values ($1, $2, $3, $4)`;

// The ON CONFLICT target is the unique (org_id, draft_id) index from migration
// 014. A retry for a draft whose order was already saved inserts nothing and
// returns no row, so the caller reads the existing order instead.
export const insertOrderWithDraft = `insert into orders (org_id, order_id, customer_id, ordered_at, draft_id)
values ($1, $2, $3, $4, $5)
on conflict (org_id, draft_id) do nothing
returning order_id`;

export const insertOrderItem = `insert into order_items (org_id, order_id, product_id, quantity, unit_price)
values ($1, $2, $3, $4, $5)`;

export const readOrder = `select o.order_id,
       o.ordered_at,
       cu.name as customer,
       cu.email,
       p.name as product,
       oi.quantity,
       oi.unit_price,
       (oi.quantity * oi.unit_price)::numeric(12, 2) as line_total
from orders o
join customers cu using (org_id, customer_id)
join order_items oi using (org_id, order_id)
join products p using (org_id, product_id)
where o.org_id = $1 and o.order_id = $2
order by p.name`;

// Every business query in this module, for the query check.
export const BUSINESS_QUERIES: string[] = [
  LIST_ORDERS_BASE,
  findCustomerByEmail,
  findProductByName,
  findOrderByDraft,
  nextOrderId,
  insertOrder,
  insertOrderWithDraft,
  insertOrderItem,
  readOrder,
];
