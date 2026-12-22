import { useState } from "react";
import { createRoot } from "react-dom/client";
import {
  Notice,
  WidgetShell,
  errorText,
  formatAmount,
  formatCell,
  isRecord,
  normalizeToolResult,
  safeAreaStyle,
  useWidget,
  type WidgetToolResult,
} from "../shared";
import "./task-status.css";

// The TaskStatus widget renders get_report_status: the progress of an MCP
// task backed by a sales report Workflow, and the finished report once it is
// published. It can also ask the server for the current status again, because
// a long task moves on after the tool call that started it.

type TopEntry = Record<string, unknown>;

type StatusSummary = {
  year: number;
  total_revenue: unknown;
  total_orders: unknown;
  total_units: unknown;
  top_month: TopEntry | null;
  top_product: TopEntry | null;
  top_customer: TopEntry | null;
};

type StatusView = {
  run_id: string;
  year: number;
  status: string;
  current_step: string;
  finished: boolean;
  error: string | null;
  summary: StatusSummary | null;
  message: string;
};

function parseSummary(value: unknown): StatusSummary | null {
  if (!isRecord(value)) return null;
  return {
    year: Number(value.year ?? 0),
    total_revenue: value.total_revenue,
    total_orders: value.total_orders,
    total_units: value.total_units,
    top_month: isRecord(value.top_month) ? value.top_month : null,
    top_product: isRecord(value.top_product) ? value.top_product : null,
    top_customer: isRecord(value.top_customer) ? value.top_customer : null,
  };
}

function parseStatus(value: unknown): StatusView | null {
  if (
    !isRecord(value) ||
    typeof value.run_id !== "string" ||
    typeof value.status !== "string"
  ) {
    return null;
  }
  return {
    run_id: value.run_id,
    year: Number(value.year ?? 0),
    status: value.status,
    current_step: formatCell(value.current_step),
    finished: value.finished === true,
    error: typeof value.error === "string" ? value.error : null,
    summary: parseSummary(value.summary),
    message: formatCell(value.message),
  };
}

const STAGES = [
  { key: "queued", label: "Queued" },
  { key: "running", label: "Reading orders and totalling" },
  { key: "awaiting_approval", label: "Waiting for an admin's approval" },
  { key: "published", label: "Published" },
] as const;

function stageIndex(status: string): number {
  if (status === "published") return 3;
  if (status === "awaiting_approval") return 2;
  if (status === "running") return 1;
  if (status === "queued") return 0;
  return 1;
}

function statusLabel(status: string): string {
  switch (status) {
    case "queued":
      return "Queued";
    case "running":
      return "Running";
    case "awaiting_approval":
      return "Awaiting approval";
    case "published":
      return "Published";
    case "refused":
      return "Refused";
    case "failed":
      return "Failed";
    default:
      return status;
  }
}

function entryLine(entry: TopEntry): string {
  const label =
    entry.month ?? entry.product ?? entry.customer ?? entry.email ?? "";
  const revenue = entry.revenue !== undefined ? formatAmount(entry.revenue) : "";
  return [formatCell(label), revenue && `revenue ${revenue}`]
    .filter(Boolean)
    .join(" · ");
}

function TaskStatus() {
  const [view, setView] = useState<StatusView | null>(null);
  const [callError, setCallError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  function handleResult(result: WidgetToolResult) {
    if (result.isError) {
      setCallError(errorText(result, "The report status could not be read."));
      return;
    }
    const parsed = parseStatus(result.structuredContent);
    if (parsed) {
      setView(parsed);
      setCallError(null);
    } else {
      setCallError("The server returned an unexpected status.");
    }
  }

  const { app, isConnected, error, hostContext } = useWidget(
    "Stockroom TaskStatus",
    {
      onToolResult: handleResult,
    },
  );

  async function refresh() {
    if (!app || !view || loading) return;
    setLoading(true);
    setCallError(null);
    try {
      const result = normalizeToolResult(
        await app.callServerTool({
          name: "get_report_status",
          arguments: { run_id: view.run_id },
        }),
      );
      handleResult(result);
    } catch (refreshError) {
      setCallError(
        refreshError instanceof Error
          ? refreshError.message
          : "Could not refresh the status.",
      );
    } finally {
      setLoading(false);
    }
  }

  const style = safeAreaStyle(hostContext);
  const active = view ? stageIndex(view.status) : -1;
  const failed =
    view !== null && (view.status === "failed" || view.status === "refused");

  return (
    <WidgetShell
      title="Sales report task"
      subtitle={
        view
          ? `${view.run_id} · ${view.year || "year unknown"}`
          : "Waiting for the report status"
      }
      style={style}
      headerRight={
        <button
          type="button"
          className="button"
          onClick={refresh}
          disabled={!app || !view || loading}
        >
          {loading ? "Refreshing…" : "Refresh"}
        </button>
      }
    >
      {!isConnected && !error ? (
        <Notice kind="info">Connecting to the host…</Notice>
      ) : null}
      {error ? (
        <Notice kind="error">
          This widget could not connect to the host: {error.message}
        </Notice>
      ) : null}
      {callError ? <Notice kind="error">{callError}</Notice> : null}

      {view ? (
        <>
          <p className="widget-lead">{view.message}</p>

          <ol className="stage-list">
            {STAGES.map((stage, index) => {
              const state = failed
                ? index < active
                  ? "done"
                  : index === active
                    ? "failed"
                    : "todo"
                : index < active
                  ? "done"
                  : index === active
                    ? "current"
                    : "todo";
              return (
                <li key={stage.key} className={`stage stage-${state}`}>
                  <span className="stage-mark" aria-hidden="true">
                    {state === "done" ? "✓" : state === "failed" ? "!" : index + 1}
                  </span>
                  <span>{stage.label}</span>
                  {state === "current" ? (
                    <span className="stage-note" aria-current="step">
                      {view.current_step}
                    </span>
                  ) : null}
                </li>
              );
            })}
          </ol>

          <p className="widget-meta">
            Status: <strong>{statusLabel(view.status)}</strong>
            {view.finished ? " (finished)" : " (still running)"}
          </p>

          {view.error ? <Notice kind="error">{view.error}</Notice> : null}

          {view.summary ? (
            <section aria-label="Published report">
              <h2 className="widget-section-title">
                Published report for {view.summary.year}
              </h2>
              <dl className="metric-grid">
                <div>
                  <dt>Revenue</dt>
                  <dd>{formatAmount(view.summary.total_revenue)}</dd>
                </div>
                <div>
                  <dt>Orders</dt>
                  <dd>{formatCell(view.summary.total_orders)}</dd>
                </div>
                <div>
                  <dt>Units</dt>
                  <dd>{formatCell(view.summary.total_units)}</dd>
                </div>
              </dl>
              <ul className="top-list">
                {view.summary.top_month ? (
                  <li>Top month: {entryLine(view.summary.top_month)}</li>
                ) : null}
                {view.summary.top_product ? (
                  <li>Top product: {entryLine(view.summary.top_product)}</li>
                ) : null}
                {view.summary.top_customer ? (
                  <li>Top customer: {entryLine(view.summary.top_customer)}</li>
                ) : null}
              </ul>
            </section>
          ) : null}
        </>
      ) : (
        <Notice kind="empty">No status yet.</Notice>
      )}
    </WidgetShell>
  );
}

createRoot(document.getElementById("root")!).render(<TaskStatus />);
