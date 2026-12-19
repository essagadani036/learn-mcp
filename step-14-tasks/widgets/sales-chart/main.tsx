import { useState } from "react";
import { createRoot } from "react-dom/client";
import {
  Notice,
  WidgetShell,
  errorText,
  formatAmount,
  formatCell,
  isRecord,
  safeAreaStyle,
  useWidget,
  type WidgetToolResult,
} from "../shared";

// The SalesChart widget renders the result of get_sales_summary as an
// accessible horizontal bar chart: each bar's label, value and count are
// real text, so screen readers read the same numbers the bars show.

type SummaryRow = Record<string, unknown>;

type SalesSummary = {
  group_by: string;
  from: string;
  to: string;
  rows: SummaryRow[];
  totalRevenue: string;
};

type View =
  | { kind: "waiting" }
  | { kind: "error"; message: string }
  | { kind: "ready"; summary: SalesSummary };

function parseSummary(value: unknown): SalesSummary | null {
  if (
    !isRecord(value) ||
    typeof value.group_by !== "string" ||
    !Array.isArray(value.rows)
  ) {
    return null;
  }
  const rows: SummaryRow[] = [];
  for (const row of value.rows) {
    if (!isRecord(row)) return null;
    rows.push(row);
  }
  return {
    group_by: value.group_by,
    from: dateText(value.from),
    to: dateText(value.to),
    rows,
    totalRevenue: formatCell(value.totalRevenue),
  };
}

function dateText(value: unknown): string {
  const text = formatCell(value);
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(text);
  return match ? match[1] : text;
}

function groupTitle(groupBy: string): string {
  switch (groupBy) {
    case "month":
      return "Revenue by month";
    case "product":
      return "Revenue by product";
    case "customer":
      return "Revenue by customer";
    default:
      return "Sales summary";
  }
}

function rangeText(summary: SalesSummary): string {
  if (
    (!summary.from && !summary.to) ||
    (summary.from === "1900-01-01" && summary.to === "2999-12-31")
  ) {
    return "All dates";
  }
  return `${summary.from || "start"} to ${summary.to || "today"}`;
}

function revenueOf(row: SummaryRow): number {
  const value = Number(row.revenue ?? 0);
  return Number.isFinite(value) ? value : 0;
}

function labelFor(row: SummaryRow, groupBy: string): string {
  const raw =
    row[groupBy] ?? row.month ?? row.product ?? row.customer ?? Object.values(row)[0];
  const text = formatCell(raw);
  if (groupBy === "month") {
    // Month rows come from a date_trunc() value, which may serialize as
    // "2025-01-01T00:00:00.000Z" or "2025-01-01".
    const match = /^(\d{4}-\d{2})/.exec(text);
    return match ? match[1] : text;
  }
  return text;
}

function extraFor(row: SummaryRow, groupBy: string): string | null {
  if (groupBy === "product") {
    if (row.units === undefined || row.units === null) return null;
    const units = Number(row.units);
    return `${formatCell(row.units)} unit${units === 1 ? "" : "s"}`;
  }
  if (groupBy === "month" || groupBy === "customer") {
    if (row.orders === undefined || row.orders === null) return null;
    const orders = Number(row.orders);
    return `${formatCell(row.orders)} order${orders === 1 ? "" : "s"}`;
  }
  return null;
}

function SalesChart() {
  const [view, setView] = useState<View>({ kind: "waiting" });

  function handleToolResult(result: WidgetToolResult) {
    if (result.isError) {
      setView({
        kind: "error",
        message: errorText(result, "The sales summary could not be loaded."),
      });
      return;
    }
    const summary = parseSummary(result.structuredContent);
    if (!summary) {
      setView({
        kind: "error",
        message:
          "The sales summary result could not be read. Try asking for a smaller date range.",
      });
      return;
    }
    setView({ kind: "ready", summary });
  }

  const { isConnected, error, hostContext } = useWidget("Stockroom SalesChart", {
    onToolResult: handleToolResult,
  });

  const style = safeAreaStyle(hostContext);

  if (error) {
    return (
      <WidgetShell title="Sales summary" style={style}>
        <Notice kind="error">Could not connect to the chat host: {error.message}</Notice>
      </WidgetShell>
    );
  }

  if (view.kind === "waiting") {
    return (
      <WidgetShell title="Sales summary" style={style}>
        <Notice>
          {isConnected ? "Waiting for the sales summary…" : "Connecting to the chat host…"}
        </Notice>
      </WidgetShell>
    );
  }

  if (view.kind === "error") {
    return (
      <WidgetShell title="Sales summary" style={style}>
        <Notice kind="error">{view.message}</Notice>
      </WidgetShell>
    );
  }

  const { summary } = view;
  const maxRevenue = summary.rows.reduce(
    (highest, row) => Math.max(highest, revenueOf(row)),
    0,
  );

  return (
    <WidgetShell
      title="Sales summary"
      subtitle={`${groupTitle(summary.group_by)} · ${rangeText(summary)}`}
      headerRight={
        <div className="total">
          <span>Total</span>
          <strong>{formatAmount(summary.totalRevenue)}</strong>
        </div>
      }
      style={style}
    >
      {summary.rows.length === 0 ? (
        <Notice kind="empty">No sales in that range.</Notice>
      ) : (
        <ol className="bars" aria-label={groupTitle(summary.group_by)}>
          {summary.rows.map((row, index) => {
            const revenue = revenueOf(row);
            const label = labelFor(row, summary.group_by);
            const extra = extraFor(row, summary.group_by);
            const width =
              maxRevenue > 0 && revenue > 0
                ? Math.min(100, Math.max(2, (revenue / maxRevenue) * 100))
                : 0;
            return (
              <li className="bar-row" key={`${label}-${index}`}>
                <span className="bar-label">{label}</span>
                <span className="bar-track" aria-hidden="true">
                  <span className="bar-fill" style={{ width: `${width}%` }} />
                </span>
                <span className="bar-value">
                  {formatAmount(row.revenue)}
                  {extra ? <span className="bar-extra">{extra}</span> : null}
                </span>
              </li>
            );
          })}
        </ol>
      )}
    </WidgetShell>
  );
}

const root = document.getElementById("root");
if (root) createRoot(root).render(<SalesChart />);
