import { z } from "zod";

// Year-end sales reports run as a Cloudflare Workflow: a tool starts one and
// returns its run ID, the Workflow reads a year of orders in pages, totals
// them by month, product and customer, saves the report, waits for a manager's
// approval event and only then publishes it. Everything below that is shared
// between the tools, the Workflow steps and the tests lives here.

export const REPORT_WORKFLOW_NAME = "learn-mcp-step-14-sales-report";
export const REPORT_APPROVAL_EVENT = "report_approved";
export const REPORT_APPROVAL_TIMEOUT = "7 days";

// Step 14: a report with more orders than this asks the user to confirm
// through the MCP Tasks input_required flow before reading the whole year.
// A real deployment tunes this to its data size; the bootcamp keeps it low so
// the flow is easy to see.
export const REPORT_CONFIRM_EVENT = "report_confirmed";
export const REPORT_CONFIRM_TIMEOUT = "7 days";
export const REPORT_CONFIRM_ORDER_COUNT = 50;

// MCP task retention and polling hint. The task must outlive the Workflow's
// longest wait (the 7-day approval), so keep a day of margin.
export const TASK_TTL_MS = 8 * 24 * 60 * 60 * 1000;
export const TASK_POLL_INTERVAL_MS = 5_000;

// Small pages keep each step well under the Workers Free plan's 10 ms CPU
// limit and its 1 MiB step result limit.
export const REPORT_PAGE_SIZE = 100;

export const REPORT_STEP_RETRIES = {
  limit: 3,
  delay: "10 seconds",
  backoff: "exponential",
} as const;

export const MIN_REPORT_YEAR = 2000;
export const MAX_REPORT_YEAR = 2100;

export const REPORT_STATUSES = [
  "queued",
  "running",
  "awaiting_approval",
  "published",
  "refused",
  "failed",
] as const;

export type ReportStatus = (typeof REPORT_STATUSES)[number];

export const FINISHED_REPORT_STATUSES: ReadonlySet<ReportStatus> = new Set([
  "published",
  "refused",
  "failed",
]);

/** A report tool error whose message is safe to show the model. */
export class ReportToolError extends Error {}
export class ReportNotFoundError extends ReportToolError {}

// ------------------------------ shared shapes ------------------------------

export const monthTotalSchema = z.object({
  month: z.string(),
  revenue: z.number(),
  orders: z.number().int(),
});

export const productTotalSchema = z.object({
  product: z.string(),
  units: z.number().int(),
  revenue: z.number(),
});

export const customerTotalSchema = z.object({
  customer_id: z.number().int(),
  customer: z.string(),
  email: z.string(),
  orders: z.number().int(),
  revenue: z.number(),
});

export const reportPartialSchema = z.object({
  total_revenue: z.number(),
  total_orders: z.number().int(),
  total_units: z.number().int(),
  by_month: z.array(monthTotalSchema),
  by_product: z.array(productTotalSchema),
  by_customer: z.array(customerTotalSchema),
});

export const reportSummarySchema = reportPartialSchema.extend({
  year: z.number().int(),
});

export const reportShortSummarySchema = z.object({
  year: z.number().int(),
  total_revenue: z.number(),
  total_orders: z.number().int(),
  total_units: z.number().int(),
  top_month: monthTotalSchema.nullable(),
  top_product: productTotalSchema.nullable(),
  top_customer: customerTotalSchema.nullable(),
});

export type MonthTotal = z.infer<typeof monthTotalSchema>;
export type ProductTotal = z.infer<typeof productTotalSchema>;
export type CustomerTotal = z.infer<typeof customerTotalSchema>;
export type ReportPartial = z.infer<typeof reportPartialSchema>;
export type ReportSummary = z.infer<typeof reportSummarySchema>;
export type ReportShortSummary = z.infer<typeof reportShortSummarySchema>;

export const reportOutcomeSchema = z.object({
  run_id: z.string(),
  status: z.enum(["published", "refused"]),
  approved_by: z.string().nullable(),
  reason: z.string().nullable(),
});

export type ReportOutcome = z.infer<typeof reportOutcomeSchema>;

// ------------------------------- tool inputs -------------------------------

export const startSalesReportInput = z
  .object({
    year: z
      .number()
      .int("Use a whole year, for example 2025.")
      .min(MIN_REPORT_YEAR, `The year must be ${MIN_REPORT_YEAR} or later.`)
      .max(MAX_REPORT_YEAR, `The year must be ${MAX_REPORT_YEAR} or earlier.`)
      .describe(
        "The calendar year to report, for example 2025. Orders placed in that year are read and totalled.",
      ),
  })
  .strict();

export const reportRunInput = z
  .object({
    run_id: z
      .string()
      .trim()
      .min(1, "Use the run_id that start_sales_report returned.")
      .max(100)
      .describe("The run ID returned by start_sales_report."),
  })
  .strict();

// The approval event's payload, validated when the Workflow receives it.
export const reportApprovalSchema = z
  .object({
    approvedBy: z.string().min(1).max(200),
    approvedAt: z.string().max(50).optional(),
  })
  .strict();

export type ReportApproval = z.infer<typeof reportApprovalSchema>;

// The outstanding MCP task input request saved on the report row. `request` is
// an embedded elicitation, exactly as tasks/get returns it to the client.
export const reportPendingInputSchema = z.object({
  key: z.string().min(1).max(100),
  request: z.object({
    method: z.string().min(1).max(100),
    params: z.record(z.string(), z.unknown()),
  }),
  asked_at: z.string().max(50),
});

export type ReportPendingInput = z.infer<typeof reportPendingInputSchema>;

// The answer the Workflow receives after the user confirms a large report.
export const reportConfirmationSchema = z
  .object({
    action: z.enum(["accept", "decline", "cancel"]),
    answeredBy: z.string().min(1).max(200),
    answeredAt: z.string().max(50).optional(),
  })
  .strict();

export type ReportConfirmation = z.infer<typeof reportConfirmationSchema>;

// The elicitation result a task's input request expects back.
export const reportElicitResultSchema = z.object({
  action: z.enum(["accept", "decline", "cancel"]),
  content: z.record(z.string(), z.unknown()).optional(),
});

// Workflow params arrive as JSON; validate the whole shape before using it.
export const salesReportParamsSchema = z
  .object({
    envelope: z
      .object({
        orgId: z.string().min(1).max(200),
        userId: z.string().min(1).max(200),
        requestId: z.string().min(1).max(200),
      })
      .strict(),
    reportId: z.string().min(1).max(100),
    year: z.number().int().min(MIN_REPORT_YEAR).max(MAX_REPORT_YEAR),
  })
  .strict();

export type SalesReportParams = z.infer<typeof salesReportParamsSchema>;

// ----------------------------- workflow status -----------------------------

export type WorkflowInstanceStatus =
  | "queued"
  | "running"
  | "paused"
  | "errored"
  | "terminated"
  | "complete"
  | "waiting"
  | "waitingForPause"
  | "rollingBack"
  | "unknown";

export type WorkflowInstanceInfo = {
  status: WorkflowInstanceStatus;
  error?: { name?: string; message?: string } | null;
  output?: unknown;
};

// The slice of the Workflows binding this server uses. Tests pass a fake.
export type ReportWorkflowInstance = {
  status(): Promise<WorkflowInstanceInfo>;
  sendEvent(event: { type: string; payload: unknown }): Promise<void>;
  /** Stops the run, used when an MCP task is cancelled. */
  terminate?(): Promise<void>;
};

export type ReportWorkflowBinding = {
  create(options: {
    id?: string;
    params?: SalesReportParams;
  }): Promise<{ id: string }>;
  get(id: string): Promise<ReportWorkflowInstance>;
};

// ---------------------------------- SQL ------------------------------------

// Read one page of orders for a year, keyset-paginated by order_id. Each row
// carries that order's lines as JSON so one query fills a whole page.
export const selectReportPage = `select o.order_id,
       to_char(o.ordered_at, 'YYYY-MM') as month,
       c.customer_id,
       c.name as customer_name,
       c.email as customer_email,
       coalesce(
         json_agg(
           json_build_object(
             'product', p.name,
             'quantity', oi.quantity,
             'unit_price', oi.unit_price
           )
           order by p.name
         ) filter (where oi.order_id is not null),
         '[]'::json
       ) as lines
from orders o
join customers c on c.org_id = o.org_id and c.customer_id = o.customer_id
left join order_items oi on oi.org_id = o.org_id and oi.order_id = o.order_id
left join products p on p.org_id = oi.org_id and p.product_id = oi.product_id
where o.org_id = $1
  and o.ordered_at >= make_date($2::int, 1, 1)
  and o.ordered_at < make_date($2::int + 1, 1, 1)
  and o.order_id > $3
group by o.order_id, o.ordered_at, c.customer_id, c.name, c.email
order by o.order_id
limit $4`;

export const selectReport = `select report_id,
       created_by,
       year,
       status,
       current_step,
       summary,
       approved_by,
       error_reason,
       pending_input,
       input_answered_by,
       cancelled_at,
       created_at,
       updated_at,
       published_at
from reports
where org_id = $1 and report_id = $2`;

// How many orders the report's year covers, read before the pages so a big
// report can ask the user to confirm first.
export const countReportOrders = `select count(*)::int as order_count
from orders
where org_id = $1
  and ordered_at >= make_date($2::int, 1, 1)
  and ordered_at < make_date($2::int + 1, 1, 1)`;

export const setReportPendingInput = `update reports
set pending_input = $3::jsonb,
    current_step = 'awaiting_confirmation',
    updated_at = now()
where org_id = $1
  and report_id = $2
  and status in ('queued', 'running')`;

export const clearReportPendingInput = `update reports
set pending_input = null,
    input_answered_by = $3,
    current_step = 'running',
    updated_at = now()
where org_id = $1 and report_id = $2`;

export const markReportCancelled = `update reports
set status = 'refused',
    current_step = 'cancelled',
    cancelled_at = coalesce(cancelled_at, now()),
    pending_input = null,
    error_reason = $3,
    updated_at = now()
where org_id = $1
  and report_id = $2
  and status not in ('published', 'refused')`;

export const insertReport = `insert into reports (org_id, report_id, created_by, year, status, current_step)
values ($1, $2, $3, $4, 'queued', 'queued')`;

export const updateReportProgress = `update reports
set status = $3,
    current_step = $4,
    updated_at = now()
where org_id = $1
  and report_id = $2
  and status in ('queued', 'running', 'awaiting_approval')`;

export const upsertReportSummary = `insert into reports (org_id, report_id, created_by, year, status, current_step, summary, updated_at)
values ($1, $2, $3, $4, 'awaiting_approval', 'awaiting_approval', $5::jsonb, now())
on conflict (org_id, report_id) do update
set status = 'awaiting_approval',
    current_step = 'awaiting_approval',
    summary = excluded.summary,
    error_reason = null,
    updated_at = now()
where reports.status in ('queued', 'running', 'awaiting_approval')`;

export const markReportPublished = `update reports
set status = 'published',
    current_step = 'published',
    approved_by = $3,
    error_reason = null,
    published_at = coalesce(published_at, now()),
    updated_at = now()
where org_id = $1 and report_id = $2`;

export const markReportRefused = `update reports
set status = 'refused',
    current_step = 'refused',
    error_reason = $3,
    updated_at = now()
where org_id = $1
  and report_id = $2
  and status not in ('published', 'refused')`;

export const markReportFailed = `update reports
set status = 'failed',
    current_step = $3,
    error_reason = $4,
    updated_at = now()
where org_id = $1
  and report_id = $2
  and status not in ('published', 'refused')`;

/** Read queries the query check verifies keep their explicit org_id filter. */
export const REPORT_READ_QUERIES: Array<[string, string]> = [
  ["report page", selectReportPage],
  ["countReportOrders", countReportOrders],
  ["selectReport", selectReport],
];

export const REPORT_WRITE_QUERIES: Array<[string, string]> = [
  ["insertReport", insertReport],
  ["updateReportProgress", updateReportProgress],
  ["upsertReportSummary", upsertReportSummary],
  ["markReportPublished", markReportPublished],
  ["markReportRefused", markReportRefused],
  ["markReportFailed", markReportFailed],
  ["setReportPendingInput", setReportPendingInput],
  ["clearReportPendingInput", clearReportPendingInput],
  ["markReportCancelled", markReportCancelled],
];

// ------------------------- totals and short summary ------------------------

export type ReportPageLine = {
  product: string;
  quantity: number | string;
  unit_price: number | string;
};

export type ReportPageRow = {
  order_id: string;
  month: string;
  customer_id: number | string;
  customer_name: string;
  customer_email: string;
  lines: ReportPageLine[] | null;
};

export function roundMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

/** Turns one page of orders (each with its lines) into partial totals. */
export function partialFromPageRows(rows: ReportPageRow[]): ReportPartial {
  let totalRevenue = 0;
  let totalOrders = 0;
  let totalUnits = 0;

  const months = new Map<string, { revenue: number; orders: number }>();
  const products = new Map<string, { units: number; revenue: number }>();
  const customers = new Map<
    number,
    {
      customer_id: number;
      customer: string;
      email: string;
      orders: number;
      revenue: number;
    }
  >();

  for (const row of rows) {
    const lines = Array.isArray(row.lines) ? row.lines : [];
    let orderRevenue = 0;
    let orderUnits = 0;

    for (const line of lines) {
      const quantity = Number(line.quantity ?? 0);
      const unitPrice = Number(line.unit_price ?? 0);
      if (!Number.isFinite(quantity) || !Number.isFinite(unitPrice)) continue;

      const lineRevenue = quantity * unitPrice;
      orderRevenue += lineRevenue;
      orderUnits += quantity;

      const product = products.get(line.product) ?? { units: 0, revenue: 0 };
      product.units += quantity;
      product.revenue += lineRevenue;
      products.set(line.product, product);
    }

    const monthKey = String(row.month);
    const month = months.get(monthKey) ?? { revenue: 0, orders: 0 };
    month.revenue += orderRevenue;
    month.orders += 1;
    months.set(monthKey, month);

    const customerId = Number(row.customer_id);
    const customer = customers.get(customerId) ?? {
      customer_id: customerId,
      customer: row.customer_name,
      email: row.customer_email,
      orders: 0,
      revenue: 0,
    };
    customer.orders += 1;
    customer.revenue += orderRevenue;
    customers.set(customerId, customer);

    totalRevenue += orderRevenue;
    totalOrders += 1;
    totalUnits += orderUnits;
  }

  return {
    total_revenue: roundMoney(totalRevenue),
    total_orders: totalOrders,
    total_units: totalUnits,
    by_month: [...months.entries()]
      .map(([month, value]) => ({
        month,
        revenue: roundMoney(value.revenue),
        orders: value.orders,
      }))
      .sort((a, b) => a.month.localeCompare(b.month)),
    by_product: [...products.entries()]
      .map(([product, value]) => ({
        product,
        units: value.units,
        revenue: roundMoney(value.revenue),
      }))
      .sort(
        (a, b) => b.revenue - a.revenue || a.product.localeCompare(b.product),
      ),
    by_customer: [...customers.values()]
      .map((customer) => ({
        ...customer,
        revenue: roundMoney(customer.revenue),
      }))
      .sort(
        (a, b) => b.revenue - a.revenue || a.customer_id - b.customer_id,
      ),
  };
}

/** Merges the partial totals saved by each page step into one report. */
export function mergeReportPartials(partials: ReportPartial[]): ReportPartial {
  let totalRevenue = 0;
  let totalOrders = 0;
  let totalUnits = 0;

  const months = new Map<string, { revenue: number; orders: number }>();
  const products = new Map<string, { units: number; revenue: number }>();
  const customers = new Map<number, CustomerTotal>();

  for (const partial of partials) {
    totalRevenue += partial.total_revenue;
    totalOrders += partial.total_orders;
    totalUnits += partial.total_units;

    for (const month of partial.by_month) {
      const current = months.get(month.month) ?? { revenue: 0, orders: 0 };
      current.revenue += month.revenue;
      current.orders += month.orders;
      months.set(month.month, current);
    }

    for (const product of partial.by_product) {
      const current = products.get(product.product) ?? { units: 0, revenue: 0 };
      current.units += product.units;
      current.revenue += product.revenue;
      products.set(product.product, current);
    }

    for (const customer of partial.by_customer) {
      const current = customers.get(customer.customer_id) ?? {
        customer_id: customer.customer_id,
        customer: customer.customer,
        email: customer.email,
        orders: 0,
        revenue: 0,
      };
      current.orders += customer.orders;
      current.revenue += customer.revenue;
      customers.set(customer.customer_id, current);
    }
  }

  return {
    total_revenue: roundMoney(totalRevenue),
    total_orders: totalOrders,
    total_units: totalUnits,
    by_month: [...months.entries()]
      .map(([month, value]) => ({
        month,
        revenue: roundMoney(value.revenue),
        orders: value.orders,
      }))
      .sort((a, b) => a.month.localeCompare(b.month)),
    by_product: [...products.entries()]
      .map(([product, value]) => ({
        product,
        units: value.units,
        revenue: roundMoney(value.revenue),
      }))
      .sort(
        (a, b) => b.revenue - a.revenue || a.product.localeCompare(b.product),
      ),
    by_customer: [...customers.values()]
      .map((customer) => ({
        ...customer,
        revenue: roundMoney(customer.revenue),
      }))
      .sort(
        (a, b) => b.revenue - a.revenue || a.customer_id - b.customer_id,
      ),
  };
}

export function buildReportSummary(
  year: number,
  partial: ReportPartial,
): ReportSummary {
  return { year, ...partial };
}

/** The small result get_report_status returns once a report is published. */
export function shortReportSummary(
  summary: ReportSummary,
): ReportShortSummary {
  let topMonth: MonthTotal | null = null;
  for (const month of summary.by_month) {
    if (topMonth === null || month.revenue > topMonth.revenue) {
      topMonth = month;
    }
  }

  return {
    year: summary.year,
    total_revenue: summary.total_revenue,
    total_orders: summary.total_orders,
    total_units: summary.total_units,
    top_month: topMonth,
    top_product: summary.by_product[0] ?? null,
    top_customer: summary.by_customer[0] ?? null,
  };
}
