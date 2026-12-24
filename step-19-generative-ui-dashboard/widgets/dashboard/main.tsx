import type { App } from "@modelcontextprotocol/ext-apps/react-with-deps";
import { useId, useState, type FormEvent, type ReactNode } from "react";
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
import {
  BarChart,
  DataTable,
  FormActions,
  FormField,
  KpiCard,
  KpiGrid,
  ReportView,
  parseDashboard,
  type Dashboard,
  type DashboardBlock,
  type TableColumn,
} from "../lib";

// The dashboard widget renders whatever show_dashboard composed for the
// user's intent: a mix of KPI cards, charts, tables, a report, the draft
// order, an import's progress and a quick order form. The model chooses the
// blocks; the server fills them with live data for the signed-in company; the
// widget only lays them out with the shared library.

type View =
  | { kind: "waiting" }
  | { kind: "error"; message: string }
  | { kind: "ready"; dashboard: Dashboard };

const DRAFT_COLUMNS: TableColumn[] = [
  { key: "product_name", header: "Product" },
  { key: "quantity", header: "Quantity", numeric: true, format: "number" },
];

const EVENT_COLUMNS: TableColumn[] = [
  { key: "event_name", header: "Event" },
  { key: "occurred_at", header: "When", format: "date" },
  { key: "payload", header: "Payload" },
];

function Section(props: {
  title?: string;
  children: ReactNode;
}) {
  return (
    <section className="section">
      {props.title ? <h2 className="section-title">{props.title}</h2> : null}
      {props.children}
    </section>
  );
}

function QuickOrderForm({ app }: { app: App | null }) {
  const fieldId = useId();
  const [email, setEmail] = useState("");
  const [product, setProduct] = useState("");
  const [quantity, setQuantity] = useState("1");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!app || busy) return;

    const trimmedEmail = email.trim();
    const trimmedProduct = product.trim();
    const units = Number(quantity);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedEmail)) {
      setFailed(true);
      setMessage("Enter the customer's email address.");
      return;
    }
    if (!trimmedProduct) {
      setFailed(true);
      setMessage("Enter the exact product name.");
      return;
    }
    if (!Number.isInteger(units) || units < 1 || units > 100) {
      setFailed(true);
      setMessage("Enter a whole-number quantity from 1 to 100.");
      return;
    }

    setBusy(true);
    setMessage(null);
    try {
      // The host proxies this call to create_order, which resolves the
      // company from the signed-in token and checks the customer and product
      // again. The form's fields are a request, never a permission.
      const result = normalizeToolResult(
        await app.callServerTool({
          name: "create_order",
          arguments: {
            customer_email: trimmedEmail,
            items: [{ product_name: trimmedProduct, quantity: units }],
          },
        }),
      );
      if (result.isError) {
        setFailed(true);
        setMessage(errorText(result, "The order could not be created."));
        return;
      }
      const orderId = isRecord(result.structuredContent)
        ? formatCell(result.structuredContent.order_id)
        : "the order";
      setFailed(false);
      setMessage(`Saved ${orderId}.`);
      setProduct("");
      setQuantity("1");
    } catch (caught) {
      setFailed(true);
      setMessage(
        caught instanceof Error
          ? `Could not create the order: ${caught.message}`
          : "Could not create the order. Try again.",
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="order-form" onSubmit={onSubmit} noValidate>
      {message ? (
        <Notice kind={failed ? "error" : "success"}>{message}</Notice>
      ) : null}
      <FormField id={`${fieldId}-email`} label="Customer email">
        <input
          id={`${fieldId}-email`}
          type="email"
          autoComplete="off"
          placeholder="customer@example.com"
          value={email}
          onChange={(event) => setEmail(event.target.value)}
          disabled={busy}
        />
      </FormField>
      <FormField id={`${fieldId}-product`} label="Product">
        <input
          id={`${fieldId}-product`}
          type="text"
          autoComplete="off"
          placeholder="Exact product name"
          value={product}
          onChange={(event) => setProduct(event.target.value)}
          disabled={busy}
        />
      </FormField>
      <FormField id={`${fieldId}-quantity`} label="Quantity">
        <input
          id={`${fieldId}-quantity`}
          type="number"
          inputMode="numeric"
          min={1}
          max={100}
          step={1}
          value={quantity}
          onChange={(event) => setQuantity(event.target.value)}
          disabled={busy}
        />
      </FormField>
      <FormActions>
        <button type="submit" className="primary" disabled={busy || !app}>
          {busy ? "Saving…" : "Save order"}
        </button>
      </FormActions>
    </form>
  );
}

function Block({ block, app }: { block: DashboardBlock; app: App | null }) {
  switch (block.type) {
    case "kpi":
      return (
        <Section title={block.title}>
          <KpiGrid>
            {block.metrics.map((metric, index) => (
              <KpiCard
                key={`${metric.label}-${index}`}
                label={metric.label}
                value={metric.value}
                hint={metric.hint}
                tone={metric.tone}
              />
            ))}
          </KpiGrid>
        </Section>
      );
    case "chart":
      return (
        <Section title={block.title}>
          <BarChart
            title={block.title}
            data={block.rows}
            total={block.total ?? undefined}
            empty="No sales in that range."
          />
        </Section>
      );
    case "table":
      return (
        <Section title={block.title}>
          <DataTable
            caption={block.title}
            columns={block.columns}
            rows={block.rows}
            footer={
              block.footer ? (
                <tr>
                  <th scope="row" colSpan={block.columns.length} className="num">
                    {block.footer}
                  </th>
                </tr>
              ) : undefined
            }
          />
        </Section>
      );
    case "report":
      return (
        <Section title={block.title}>
          <ReportView
            status={block.status}
            currentStep={block.current_step}
            finished={block.finished}
            error={block.error}
            summary={block.summary}
            message={block.message}
          />
        </Section>
      );
    case "draft":
      return (
        <Section title={block.title}>
          {block.draft ? (
            <>
              <p className="widget-meta">
                {block.draft.customer_email ?? "No customer yet"} ·{" "}
                {block.draft.ordered_at ?? "today"} ·{" "}
                {block.draft.total_units} unit
                {block.draft.total_units === 1 ? "" : "s"}
              </p>
              <DataTable
                caption="Draft order lines"
                columns={DRAFT_COLUMNS}
                rows={block.draft.items}
                empty="The draft has no lines yet."
              />
            </>
          ) : (
            <Notice kind="empty">
              No draft order yet. Add products with add_to_draft.
            </Notice>
          )}
        </Section>
      );
    case "imports": {
      const handled = block.rows_done + block.rows_failed;
      const percent =
        block.total_rows > 0
          ? Math.min(100, Math.round((handled / block.total_rows) * 100))
          : 0;
      return (
        <Section title={block.title}>
          <p className="widget-meta">
            Import {block.import_id} ·{" "}
            <span className="chip">{block.status}</span>
          </p>
          <div className="progress">
            <div
              className="progress-track"
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={block.total_rows}
              aria-valuenow={handled}
              aria-label="Import progress"
            >
              <span className="progress-fill" style={{ width: `${percent}%` }} />
            </div>
            <span className="widget-meta">
              {block.rows_done} saved · {block.rows_failed} failed ·{" "}
              {block.remaining_rows} remaining of {block.total_rows}
            </span>
          </div>
          {block.status_reason ? (
            <Notice kind="error">{block.status_reason}</Notice>
          ) : null}
          {block.import_id === "" || block.status === "not_found" ? (
            <Notice kind="empty">{block.message}</Notice>
          ) : null}
        </Section>
      );
    }
    case "events":
      return (
        <Section title={block.title}>
          <DataTable
            caption="Recent business events"
            columns={EVENT_COLUMNS}
            rows={block.events.map((event) => ({
              event_name: event.event_name,
              occurred_at: event.occurred_at,
              payload: event.payload,
            }))}
            empty="No events yet for this company."
          />
        </Section>
      );
    case "form":
      return (
        <Section title={block.title}>
          <QuickOrderForm app={app} />
        </Section>
      );
  }
}

function DashboardWidget() {
  const [view, setView] = useState<View>({ kind: "waiting" });

  function handleToolResult(result: WidgetToolResult) {
    if (result.isError) {
      setView({
        kind: "error",
        message: errorText(result, "The dashboard could not be loaded."),
      });
      return;
    }
    const dashboard = parseDashboard(result.structuredContent);
    if (!dashboard) {
      setView({
        kind: "error",
        message:
          "The dashboard result could not be read. Try asking for fewer blocks.",
      });
      return;
    }
    setView({ kind: "ready", dashboard });
  }

  const { app, isConnected, error, hostContext } = useWidget(
    "Stockroom Dashboard",
    { onToolResult: handleToolResult },
  );

  const style = safeAreaStyle(hostContext);

  if (error) {
    return (
      <WidgetShell title="Sales dashboard" style={style}>
        <Notice kind="error">
          Could not connect to the chat host: {error.message}
        </Notice>
      </WidgetShell>
    );
  }

  if (view.kind === "waiting") {
    return (
      <WidgetShell title="Sales dashboard" style={style}>
        <Notice>
          {isConnected
            ? "Waiting for the dashboard…"
            : "Connecting to the chat host…"}
        </Notice>
      </WidgetShell>
    );
  }

  if (view.kind === "error") {
    return (
      <WidgetShell title="Sales dashboard" style={style}>
        <Notice kind="error">{view.message}</Notice>
      </WidgetShell>
    );
  }

  const { dashboard } = view;

  return (
    <WidgetShell
      title={dashboard.title}
      subtitle={dashboard.subtitle}
      style={style}
    >
      <div className="dashboard">
        {dashboard.blocks.map((block, index) => (
          <Block key={`${block.type}-${index}`} block={block} app={app} />
        ))}
      </div>
      {dashboard.generated_at ? (
        <p className="widget-meta">
          Built {dashboard.generated_at} for the signed-in company only.
        </p>
      ) : null}
    </WidgetShell>
  );
}

const root = document.getElementById("root");
if (root) createRoot(root).render(<DashboardWidget />);
