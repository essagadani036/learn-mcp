import { formatAmount, formatCell } from "../shared";

// The report part of the library: the stage list and the published summary of
// a year-end sales report. The task-status widget and the dashboard both use
// it, with the same props.

export type ReportTopEntry = Record<string, unknown>;

export type ReportSummary = {
  year: number;
  total_revenue: unknown;
  total_orders: unknown;
  total_units: unknown;
  top_month: ReportTopEntry | null;
  top_product: ReportTopEntry | null;
  top_customer: ReportTopEntry | null;
};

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

export function statusLabel(status: string): string {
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

function entryLine(entry: ReportTopEntry): string {
  const label =
    entry.month ?? entry.product ?? entry.customer ?? entry.email ?? "";
  const revenue = entry.revenue !== undefined ? formatAmount(entry.revenue) : "";
  return [formatCell(label), revenue && `revenue ${revenue}`]
    .filter(Boolean)
    .join(" · ");
}

export function ReportSummaryView({ summary }: { summary: ReportSummary }) {
  return (
    <section aria-label="Published report" className="report-summary">
      <h2 className="section-title">Published report for {summary.year}</h2>
      <dl className="metric-grid">
        <div>
          <dt>Revenue</dt>
          <dd>{formatAmount(summary.total_revenue)}</dd>
        </div>
        <div>
          <dt>Orders</dt>
          <dd>{formatCell(summary.total_orders)}</dd>
        </div>
        <div>
          <dt>Units</dt>
          <dd>{formatCell(summary.total_units)}</dd>
        </div>
      </dl>
      <ul className="top-list">
        {summary.top_month ? (
          <li>Top month: {entryLine(summary.top_month)}</li>
        ) : null}
        {summary.top_product ? (
          <li>Top product: {entryLine(summary.top_product)}</li>
        ) : null}
        {summary.top_customer ? (
          <li>Top customer: {entryLine(summary.top_customer)}</li>
        ) : null}
      </ul>
    </section>
  );
}

export function ReportView(props: {
  status: string;
  currentStep: string;
  finished: boolean;
  error: string | null;
  summary: ReportSummary | null;
  message?: string;
}) {
  const active = stageIndex(props.status);
  const failed = props.status === "failed" || props.status === "refused";

  return (
    <>
      {props.message ? <p className="widget-lead">{props.message}</p> : null}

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
                  {props.currentStep}
                </span>
              ) : null}
            </li>
          );
        })}
      </ol>

      <p className="widget-meta">
        Status: <strong>{statusLabel(props.status)}</strong>
        {props.finished ? " (finished)" : " (still running)"}
      </p>

      {props.error ? <p className="notice notice-error">{props.error}</p> : null}

      {props.summary ? <ReportSummaryView summary={props.summary} /> : null}
    </>
  );
}
