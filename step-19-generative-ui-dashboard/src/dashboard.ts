import { z } from "zod";
import { forTenant } from "./db";
import { getOrderImportStatus } from "./import-service";
import { selectLatestImportId } from "./imports";
import { getReportStatus } from "./report-service";
import { selectRecentEvents } from "./events";
import { userStateFor } from "./user-state";
import {
  buildListOrdersQuery,
  buildSummaryQuery,
  buildTotalsQuery,
  isoDate,
} from "./orders";
import type { ReportWorkflowBinding } from "./reports";
import type { Tenant } from "./tenant";

// Generative UI, the approved-parts way (book lesson 20.10): the model does
// not write HTML. It composes a screen from a small library of blocks, and this
// module fills each block with live data for the signed-in company. The widget
// (widgets/dashboard) only lays the filled blocks out.
//
// Every block reads through forTenant (so row-level security and the tenant
// router apply) or through an existing tenant-scoped service. No block takes a
// company or user ID: the tenant comes from the verified token.

const periodFields = {
  from: isoDate
    .default("1900-01-01")
    .describe("Start of the date range (YYYY-MM-DD)."),
  to: isoDate
    .default("2999-12-31")
    .describe("End of the date range (YYYY-MM-DD)."),
};

// The approved parts. Each one is a small, well-described component the model
// can pick, and a new part is added here and in widgets/lib together.
export const dashboardBlockInput = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("kpi"),
      ...periodFields,
    })
    .strict()
    .describe(
      "KPI cards: revenue, orders, units, customers, average order value and a simple next-month projection for the period.",
    ),
  z
    .object({
      type: z.literal("chart"),
      group_by: z
        .enum(["month", "product", "customer"])
        .describe(
          "month: revenue over time. product: best products. customer: best customers.",
        ),
      ...periodFields,
    })
    .strict()
    .describe("A bar chart of sales grouped by month, product or customer."),
  z
    .object({
      type: z.literal("table"),
      source: z
        .enum(["orders", "products", "customers"])
        .describe(
          "orders: individual orders. products: product totals. customers: customer totals.",
        ),
      limit: z
        .number()
        .int()
        .min(1)
        .max(20)
        .default(5)
        .describe("How many rows to show (1 to 20)."),
      ...periodFields,
    })
    .strict()
    .describe("A table of orders, product totals or customer totals."),
  z
    .object({
      type: z.literal("report"),
      run_id: z
        .string()
        .trim()
        .min(1)
        .max(200)
        .describe("The run_id returned by start_sales_report."),
    })
    .strict()
    .describe("The status and published summary of a year-end sales report."),
  z
    .object({ type: z.literal("draft") })
    .strict()
    .describe("The signed-in user's draft order, from their Durable Object."),
  z
    .object({
      type: z.literal("imports"),
      import_id: z
        .string()
        .trim()
        .min(1)
        .max(100)
        .optional()
        .describe(
          "The import to show. Leave it out for the signed-in user's latest import.",
        ),
    })
    .strict()
    .describe("The progress of a background order import."),
  z
    .object({
      type: z.literal("events"),
      limit: z
        .number()
        .int()
        .min(1)
        .max(10)
        .default(5)
        .describe("How many recent events to show (1 to 10)."),
    })
    .strict()
    .describe("Recent business events, such as new orders and sales thresholds."),
  z
    .object({ type: z.literal("form") })
    .strict()
    .describe("A quick order-entry form that calls create_order when submitted."),
]);

export const showDashboardInput = z
  .object({
    title: z
      .string()
      .trim()
      .min(1)
      .max(80)
      .optional()
      .describe("A short screen title, for example 'Last quarter at a glance'."),
    subtitle: z
      .string()
      .trim()
      .max(160)
      .optional()
      .describe("One line under the title, for example the period in words."),
    blocks: z
      .array(dashboardBlockInput)
      .min(1)
      .max(6)
      .describe(
        "The screen, in order. Compose the smallest set of blocks that answers the user's intent; do not add blocks they did not ask for.",
      ),
  })
  .strict()
  .superRefine((value, ctx) => {
    for (const [index, block] of value.blocks.entries()) {
      if (
        "from" in block &&
        "to" in block &&
        block.from > block.to
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["blocks", index, "from"],
          message: "The start date must be on or before the end date.",
        });
      }
    }
  });

export type ShowDashboardInput = z.infer<typeof showDashboardInput>;
export type DashboardBlockInput = z.infer<typeof dashboardBlockInput>;

type FilledBlock = { type: string; title?: string } & Record<string, unknown>;

export type DashboardResult = {
  title: string;
  subtitle: string;
  generated_at: string;
  blocks: FilledBlock[];
};

const money = (value: number): string => value.toFixed(2);

function rangeHint(from: string, to: string): string {
  if (from === "1900-01-01" && to === "2999-12-31") return "all dates";
  return `${from} to ${to}`;
}

function monthLabel(value: unknown): string {
  const text =
    value instanceof Date ? value.toISOString() : String(value ?? "");
  const match = /^(\d{4})-(\d{2})/.exec(text);
  return match ? `${match[1]}-${match[2]}` : text;
}

function chartLabel(row: Record<string, unknown>, groupBy: string): string {
  const raw =
    row[groupBy] ??
    row.month ??
    row.product ??
    row.customer ??
    Object.values(row)[0];
  return groupBy === "month" ? monthLabel(raw) : String(raw ?? "–");
}

function chartExtra(row: Record<string, unknown>, groupBy: string): string | undefined {
  if (groupBy === "product" && row.units !== undefined) {
    const units = Number(row.units);
    return `${units} unit${units === 1 ? "" : "s"}`;
  }
  if (
    (groupBy === "month" || groupBy === "customer") &&
    row.orders !== undefined
  ) {
    const orders = Number(row.orders);
    return `${orders} order${orders === 1 ? "" : "s"}`;
  }
  return undefined;
}

async function fillKpi(
  tenant: Tenant,
  block: Extract<DashboardBlockInput, { type: "kpi" }>,
): Promise<FilledBlock> {
  const totalsQuery = buildTotalsQuery(tenant.orgId, {
    from: block.from,
    to: block.to,
  });
  const monthlyQuery = buildSummaryQuery(tenant.orgId, {
    group_by: "month",
    from: block.from,
    to: block.to,
  });

  const { totals, monthly } = await forTenant(tenant, async (client) => {
    const totalsResult = await client.query(
      totalsQuery.text,
      totalsQuery.values,
    );
    const monthlyResult = await client.query(
      monthlyQuery.text,
      monthlyQuery.values,
    );
    return {
      totals: (totalsResult.rows[0] ?? {}) as Record<string, unknown>,
      monthly: monthlyResult.rows as Array<Record<string, unknown>>,
    };
  });

  const revenue = Number(totals.revenue ?? 0);
  const orders = Number(totals.orders ?? 0);
  const units = Number(totals.units ?? 0);
  const customers = Number(totals.customers ?? 0);

  const metrics: Array<Record<string, unknown>> = [
    {
      label: "Revenue",
      value: money(revenue),
      hint: rangeHint(block.from, block.to),
      tone: "neutral",
    },
    { label: "Orders", value: String(orders), tone: "neutral" },
    { label: "Units sold", value: String(units), tone: "neutral" },
    {
      label: "Customers",
      value: String(customers),
      tone: "neutral",
    },
    {
      label: "Average order",
      value: money(orders > 0 ? revenue / orders : 0),
      tone: "neutral",
    },
  ];

  // A projection is arithmetic on past months, not a promise. The server does
  // it (the model must never do arithmetic itself) and the label says exactly
  // what it is.
  const recentMonths = monthly
    .map((row) => Number(row.revenue ?? 0))
    .filter((value) => Number.isFinite(value))
    .slice(-3);
  if (recentMonths.length >= 2) {
    const projection =
      recentMonths.reduce((sum, value) => sum + value, 0) /
      recentMonths.length;
    metrics.push({
      label: "Next month (projection)",
      value: money(projection),
      hint: `Average of the last ${recentMonths.length} months. A simple projection, not a promise.`,
      tone: "warning",
    });
  }

  return { type: "kpi", metrics };
}

async function fillChart(
  tenant: Tenant,
  block: Extract<DashboardBlockInput, { type: "chart" }>,
): Promise<FilledBlock> {
  const query = buildSummaryQuery(tenant.orgId, {
    group_by: block.group_by,
    from: block.from,
    to: block.to,
  });
  const rows = await forTenant(tenant, async (client) => {
    const result = await client.query(query.text, query.values);
    return result.rows as Array<Record<string, unknown>>;
  });

  const total = rows.reduce((sum, row) => sum + Number(row.revenue ?? 0), 0);
  const title =
    block.group_by === "month"
      ? "Revenue by month"
      : block.group_by === "product"
        ? "Revenue by product"
        : "Revenue by customer";

  return {
    type: "chart",
    title,
    group_by: block.group_by,
    rows: rows.map((row) => ({
      label: chartLabel(row, block.group_by),
      value: Number(row.revenue ?? 0),
      display: money(Number(row.revenue ?? 0)),
      extra: chartExtra(row, block.group_by),
    })),
    total: money(total),
  };
}

async function fillTable(
  tenant: Tenant,
  block: Extract<DashboardBlockInput, { type: "table" }>,
): Promise<FilledBlock> {
  if (block.source === "orders") {
    const query = buildListOrdersQuery(tenant.orgId, {
      from: block.from,
      to: block.to,
      limit: block.limit,
    });
    const rows = await forTenant(tenant, async (client) => {
      const result = await client.query(query.text, query.values);
      return result.rows as Array<Record<string, unknown>>;
    });
    const orders = rows.slice(0, block.limit);
    const total = orders.reduce((sum, row) => sum + Number(row.total ?? 0), 0);
    return {
      type: "table",
      title: "Orders",
      columns: [
        { key: "order_id", header: "Order" },
        { key: "ordered_at", header: "Date", format: "date" },
        { key: "customer", header: "Customer" },
        { key: "city", header: "City" },
        { key: "items", header: "Items", numeric: true, format: "number" },
        { key: "total", header: "Total", numeric: true, format: "amount" },
      ],
      rows: orders,
      footer: `${orders.length} order(s) on this page · ${money(total)} total`,
    };
  }

  const groupBy = block.source === "products" ? "product" : "customer";
  const query = buildSummaryQuery(tenant.orgId, {
    group_by: groupBy,
    from: block.from,
    to: block.to,
  });
  const rows = await forTenant(tenant, async (client) => {
    const result = await client.query(query.text, query.values);
    return (result.rows as Array<Record<string, unknown>>).slice(0, block.limit);
  });

  return block.source === "products"
    ? {
        type: "table",
        title: "Products",
        columns: [
          { key: "product", header: "Product" },
          { key: "units", header: "Units", numeric: true, format: "number" },
          { key: "revenue", header: "Revenue", numeric: true, format: "amount" },
        ],
        rows,
      }
    : {
        type: "table",
        title: "Customers",
        columns: [
          { key: "customer", header: "Customer" },
          { key: "email", header: "Email" },
          { key: "orders", header: "Orders", numeric: true, format: "number" },
          { key: "revenue", header: "Revenue", numeric: true, format: "amount" },
        ],
        rows,
      };
}

async function fillReport(
  tenant: Tenant,
  block: Extract<DashboardBlockInput, { type: "report" }>,
  workflow?: ReportWorkflowBinding,
): Promise<FilledBlock> {
  const status = await getReportStatus(tenant, block.run_id, workflow);

  if (status === null) {
    return {
      type: "report",
      title: "Sales report",
      run_id: block.run_id,
      status: "not_found",
      current_step: "",
      finished: true,
      error: null,
      summary: null,
      message:
        "No report found with that ID for your company. Check the run_id returned by start_sales_report.",
    };
  }

  return {
    type: "report",
    title: "Sales report",
    run_id: status.run_id,
    status: status.status,
    current_step: status.current_step,
    finished: status.finished,
    error: status.error,
    summary: status.summary,
    message: status.message,
  };
}

async function fillDraft(tenant: Tenant): Promise<FilledBlock> {
  const draft = await userStateFor(tenant).viewDraft();

  return {
    type: "draft",
    title: "Draft order",
    draft: draft
      ? {
          draft_id: draft.draft_id,
          customer_email: draft.customer_email,
          ordered_at: draft.ordered_at,
          items: draft.items,
          total_units: draft.items.reduce((sum, item) => sum + item.quantity, 0),
          updated_at: new Date(draft.updated_at).toISOString(),
        }
      : null,
  };
}

async function fillImports(
  tenant: Tenant,
  block: Extract<DashboardBlockInput, { type: "imports" }>,
): Promise<FilledBlock> {
  let importId = block.import_id;

  if (importId === undefined) {
    const latest = await forTenant(tenant, async (client) => {
      const result = await client.query(selectLatestImportId, [
        tenant.orgId,
        tenant.userId,
      ]);
      return result.rows[0] as { import_id: string } | undefined;
    });
    importId = latest?.import_id;
  }

  if (importId === undefined) {
    return {
      type: "imports",
      title: "Order import",
      import_id: "",
      status: "none",
      total_rows: 0,
      rows_done: 0,
      rows_failed: 0,
      remaining_rows: 0,
      finished: true,
      status_reason: null,
      message: "No imports yet. Start one with bulk_import_orders.",
    };
  }

  const status = await getOrderImportStatus(tenant, importId);
  if (status === null) {
    return {
      type: "imports",
      title: "Order import",
      import_id: importId,
      status: "not_found",
      total_rows: 0,
      rows_done: 0,
      rows_failed: 0,
      remaining_rows: 0,
      finished: true,
      status_reason: null,
      message:
        "No import with that ID was started by the signed-in user in this company.",
    };
  }

  return {
    type: "imports",
    title: "Order import",
    import_id: status.import_id,
    status: status.status,
    total_rows: status.total_rows,
    rows_done: status.rows_done,
    rows_failed: status.rows_failed,
    remaining_rows: status.remaining_rows,
    finished: status.finished,
    status_reason: status.status_reason,
    message: status.message,
  };
}

async function fillEvents(
  tenant: Tenant,
  block: Extract<DashboardBlockInput, { type: "events" }>,
): Promise<FilledBlock> {
  const events = await forTenant(tenant, async (client) => {
    const result = await client.query(selectRecentEvents, [
      tenant.orgId,
      null,
      block.limit,
    ]);
    return result.rows.map((row) => ({
      event_id: String(row.event_id),
      event_name: String(row.event_name),
      payload: (row.payload ?? {}) as Record<string, unknown>,
      occurred_at:
        row.created_at instanceof Date
          ? row.created_at.toISOString()
          : new Date(String(row.created_at)).toISOString(),
    }));
  });

  return { type: "events", title: "Recent events", events };
}

function blockName(block: FilledBlock): string {
  switch (block.type) {
    case "kpi":
      return "KPI cards";
    case "chart":
      return String(block.title ?? "chart");
    case "table":
      return `${String(block.title ?? "table")} table`;
    case "report":
      return "sales report status";
    case "draft":
      return "draft order";
    case "imports":
      return "import progress";
    case "events":
      return "recent events";
    case "form":
      return "quick order form";
    default:
      return block.type;
  }
}

/**
 * Fills the composed screen with live data. Each block goes through a
 * tenant-scoped path, so a dashboard can only ever show the caller's company.
 */
export async function fillDashboard(
  tenant: Tenant,
  input: ShowDashboardInput,
  workflow?: ReportWorkflowBinding,
): Promise<{ dashboard: DashboardResult; text: string }> {
  const blocks: FilledBlock[] = [];

  for (const block of input.blocks) {
    switch (block.type) {
      case "kpi":
        blocks.push(await fillKpi(tenant, block));
        break;
      case "chart":
        blocks.push(await fillChart(tenant, block));
        break;
      case "table":
        blocks.push(await fillTable(tenant, block));
        break;
      case "report":
        blocks.push(await fillReport(tenant, block, workflow));
        break;
      case "draft":
        blocks.push(await fillDraft(tenant));
        break;
      case "imports":
        blocks.push(await fillImports(tenant, block));
        break;
      case "events":
        blocks.push(await fillEvents(tenant, block));
        break;
      case "form":
        blocks.push({ type: "form", title: "Quick order" });
        break;
    }
  }

  const firstPeriod = input.blocks.find(
    (block): block is Extract<DashboardBlockInput, { from: string; to: string }> =>
      "from" in block && "to" in block,
  );

  const dashboard: DashboardResult = {
    title: input.title ?? "Sales dashboard",
    subtitle:
      input.subtitle ??
      (firstPeriod
        ? rangeHint(firstPeriod.from, firstPeriod.to)
        : "Live figures for your company"),
    generated_at: new Date().toISOString().slice(0, 16).replace("T", " ") + " UTC",
    blocks,
  };

  const text = `Dashboard "${dashboard.title}" for your company: ${blocks
    .map(blockName)
    .join(", ")}. Every figure comes from a tenant-scoped tool result.`;

  return { dashboard, text };
}
