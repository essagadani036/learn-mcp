import { formatCell, isRecord } from "../shared";
import type { ChartDatum } from "./BarChart";
import type { TableColumn, TableRow } from "./DataTable";
import type { KpiTone } from "./KpiCard";
import type { ReportSummary } from "./ReportView";

// The dashboard's shape, as the server sends it in structuredContent. Every
// block is already filled with data (the widget never queries anything), and
// every value is parsed defensively: a host or an older server may send less
// than this file expects, and the widget shows what it can read instead of
// crashing.
//
// The block types are the approved parts the model may compose: kpi, chart,
// table, report, draft, imports, events and form. New parts are added here and
// in src/dashboard.ts together.

export type DashboardKpi = {
  label: string;
  value: string;
  hint?: string;
  tone: KpiTone;
};

export type DashboardDraft = {
  draft_id: string;
  customer_email: string | null;
  ordered_at: string | null;
  items: Array<{ product_name: string; quantity: number }>;
  total_units: number;
  updated_at: string;
};

export type DashboardEvent = {
  event_id: string;
  event_name: string;
  payload: Record<string, unknown>;
  occurred_at: string;
};

export type DashboardBlock =
  | { type: "kpi"; title?: string; metrics: DashboardKpi[] }
  | {
      type: "chart";
      title: string;
      group_by: string;
      rows: ChartDatum[];
      total: string | null;
    }
  | {
      type: "table";
      title: string;
      columns: TableColumn[];
      rows: TableRow[];
      footer: string | null;
    }
  | {
      type: "report";
      title: string;
      run_id: string;
      status: string;
      current_step: string;
      finished: boolean;
      error: string | null;
      summary: ReportSummary | null;
      message: string;
    }
  | { type: "draft"; title: string; draft: DashboardDraft | null }
  | {
      type: "imports";
      title: string;
      import_id: string;
      status: string;
      total_rows: number;
      rows_done: number;
      rows_failed: number;
      remaining_rows: number;
      finished: boolean;
      status_reason: string | null;
      message: string;
    }
  | { type: "events"; title: string; events: DashboardEvent[] }
  | { type: "form"; title: string };

export type Dashboard = {
  title: string;
  subtitle: string;
  generated_at: string;
  blocks: DashboardBlock[];
};

function text(value: unknown, fallback = ""): string {
  return typeof value === "string" && value.trim() !== "" ? value : fallback;
}

function count(value: unknown): number {
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) ? number : 0;
}

function kpiTone(value: unknown): KpiTone {
  return value === "positive" ||
    value === "warning" ||
    value === "negative" ||
    value === "neutral"
    ? value
    : "neutral";
}

function parseKpis(value: unknown): DashboardKpi[] {
  if (!Array.isArray(value)) return [];
  const metrics: DashboardKpi[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    metrics.push({
      label: formatCell(item.label),
      value: formatCell(item.value),
      hint:
        typeof item.hint === "string" && item.hint !== ""
          ? item.hint
          : undefined,
      tone: kpiTone(item.tone),
    });
  }
  return metrics;
}

function parseChartRows(value: unknown): ChartDatum[] {
  if (!Array.isArray(value)) return [];
  const rows: ChartDatum[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    rows.push({
      label: formatCell(item.label),
      value: count(item.value),
      display: formatCell(item.display),
      extra:
        typeof item.extra === "string" && item.extra !== ""
          ? item.extra
          : undefined,
    });
  }
  return rows;
}

function parseColumns(value: unknown): TableColumn[] {
  if (!Array.isArray(value)) return [];
  const columns: TableColumn[] = [];
  for (const item of value) {
    if (!isRecord(item) || typeof item.key !== "string") continue;
    const format =
      item.format === "amount" ||
      item.format === "number" ||
      item.format === "date" ||
      item.format === "text"
        ? item.format
        : undefined;
    columns.push({
      key: item.key,
      header: text(item.header, item.key),
      numeric: item.numeric === true,
      format,
    });
  }
  return columns;
}

function parseReportSummary(value: unknown): ReportSummary | null {
  if (!isRecord(value)) return null;
  return {
    year: count(value.year),
    total_revenue: value.total_revenue,
    total_orders: value.total_orders,
    total_units: value.total_units,
    top_month: isRecord(value.top_month) ? value.top_month : null,
    top_product: isRecord(value.top_product) ? value.top_product : null,
    top_customer: isRecord(value.top_customer) ? value.top_customer : null,
  };
}

function parseDraft(value: unknown): DashboardDraft | null {
  if (!isRecord(value) || typeof value.draft_id !== "string") return null;
  const items: Array<{ product_name: string; quantity: number }> = [];
  if (Array.isArray(value.items)) {
    for (const item of value.items) {
      if (!isRecord(item)) continue;
      items.push({
        product_name: formatCell(item.product_name),
        quantity: count(item.quantity),
      });
    }
  }
  return {
    draft_id: value.draft_id,
    customer_email:
      typeof value.customer_email === "string" ? value.customer_email : null,
    ordered_at: typeof value.ordered_at === "string" ? value.ordered_at : null,
    items,
    total_units: count(value.total_units),
    updated_at: formatCell(value.updated_at),
  };
}

function parseEvents(value: unknown): DashboardEvent[] {
  if (!Array.isArray(value)) return [];
  const events: DashboardEvent[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    events.push({
      event_id: formatCell(item.event_id),
      event_name: formatCell(item.event_name),
      payload: isRecord(item.payload) ? item.payload : {},
      occurred_at: formatCell(item.occurred_at),
    });
  }
  return events;
}

function parseBlock(value: unknown): DashboardBlock | null {
  if (!isRecord(value)) return null;

  switch (value.type) {
    case "kpi":
      return {
        type: "kpi",
        title: typeof value.title === "string" ? value.title : undefined,
        metrics: parseKpis(value.metrics),
      };
    case "chart":
      return {
        type: "chart",
        title: text(value.title, "Chart"),
        group_by: text(value.group_by),
        rows: parseChartRows(value.rows),
        total: typeof value.total === "string" ? value.total : null,
      };
    case "table": {
      const rows: TableRow[] = [];
      if (Array.isArray(value.rows)) {
        for (const row of value.rows) {
          if (isRecord(row)) rows.push(row);
        }
      }
      return {
        type: "table",
        title: text(value.title, "Table"),
        columns: parseColumns(value.columns),
        rows,
        footer: typeof value.footer === "string" ? value.footer : null,
      };
    }
    case "report":
      return {
        type: "report",
        title: text(value.title, "Sales report"),
        run_id: formatCell(value.run_id),
        status: text(value.status, "unknown"),
        current_step: text(value.current_step),
        finished: value.finished === true,
        error: typeof value.error === "string" ? value.error : null,
        summary: parseReportSummary(value.summary),
        message: text(value.message),
      };
    case "draft":
      return {
        type: "draft",
        title: text(value.title, "Draft order"),
        draft: parseDraft(value.draft),
      };
    case "imports":
      return {
        type: "imports",
        title: text(value.title, "Order import"),
        import_id: formatCell(value.import_id),
        status: text(value.status, "unknown"),
        total_rows: count(value.total_rows),
        rows_done: count(value.rows_done),
        rows_failed: count(value.rows_failed),
        remaining_rows: count(value.remaining_rows),
        finished: value.finished === true,
        status_reason:
          typeof value.status_reason === "string" ? value.status_reason : null,
        message: text(value.message),
      };
    case "events":
      return {
        type: "events",
        title: text(value.title, "Recent events"),
        events: parseEvents(value.events),
      };
    case "form":
      return { type: "form", title: text(value.title, "Quick order") };
    default:
      return null;
  }
}

export function parseDashboard(value: unknown): Dashboard | null {
  if (!isRecord(value) || !Array.isArray(value.blocks)) return null;
  const blocks: DashboardBlock[] = [];
  for (const item of value.blocks) {
    const block = parseBlock(item);
    if (block) blocks.push(block);
  }
  return {
    title: text(value.title, "Sales dashboard"),
    subtitle: text(value.subtitle),
    generated_at: text(value.generated_at),
    blocks,
  };
}
