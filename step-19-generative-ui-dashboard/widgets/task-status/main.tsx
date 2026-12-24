import { useState } from "react";
import { createRoot } from "react-dom/client";
import {
  Notice,
  WidgetShell,
  errorText,
  formatCell,
  isRecord,
  normalizeToolResult,
  safeAreaStyle,
  useWidget,
  type WidgetToolResult,
} from "../shared";
import { ReportView } from "../lib";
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
        <ReportView
          status={view.status}
          currentStep={view.current_step}
          finished={view.finished}
          error={view.error}
          summary={view.summary}
          message={view.message}
        />
      ) : (
        <Notice kind="empty">No status yet.</Notice>
      )}
    </WidgetShell>
  );
}

createRoot(document.getElementById("root")!).render(<TaskStatus />);
