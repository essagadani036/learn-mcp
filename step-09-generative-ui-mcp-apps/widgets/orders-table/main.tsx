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

// The OrdersTable widget renders the result of list_orders. It can also call
// list_orders again through the host to load the next page.

type OrderRow = {
  order_id: string;
  ordered_at: string;
  customer: string;
  city: string;
  items: number;
  total: string;
};

type OrdersPage = {
  orders: OrderRow[];
  nextCursor: string | null;
  summary: string;
};

type View =
  | { kind: "waiting" }
  | { kind: "error"; message: string }
  | { kind: "ready"; page: OrdersPage };

function parseOrdersPage(value: unknown): OrdersPage | null {
  if (!isRecord(value) || !Array.isArray(value.orders)) return null;

  const orders: OrderRow[] = [];
  for (const item of value.orders) {
    if (!isRecord(item)) return null;
    const items = typeof item.items === "number" ? item.items : Number(item.items);
    orders.push({
      order_id: formatCell(item.order_id),
      ordered_at: formatCell(item.ordered_at),
      customer: formatCell(item.customer),
      city: formatCell(item.city),
      items,
      total: formatCell(item.total),
    });
  }

  return {
    orders,
    nextCursor:
      typeof value.nextCursor === "string" && value.nextCursor.length > 0
        ? value.nextCursor
        : null,
    summary: typeof value.summary === "string" ? value.summary : "",
  };
}

function OrdersTable() {
  const [view, setView] = useState<View>({ kind: "waiting" });
  const [input, setInput] = useState<Record<string, unknown>>({});
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);

  function handleToolResult(result: WidgetToolResult) {
    setLoadError(null);
    if (result.isError) {
      setView({
        kind: "error",
        message: errorText(result, "The orders could not be loaded."),
      });
      return;
    }
    const page = parseOrdersPage(result.structuredContent);
    if (!page) {
      setView({
        kind: "error",
        message:
          "The orders result could not be read. Try asking for a smaller page of orders.",
      });
      return;
    }
    setView({ kind: "ready", page });
  }

  const { app, isConnected, error, hostContext } = useWidget(
    "Stockroom OrdersTable",
    {
      onToolInput: (args) => setInput(args ?? {}),
      onToolResult: handleToolResult,
    },
  );

  async function loadMore() {
    if (!app || view.kind !== "ready" || !view.page.nextCursor || loadingMore) {
      return;
    }
    setLoadingMore(true);
    setLoadError(null);
    try {
      // The host proxies this call to the same tenant-scoped list_orders tool.
      const result = normalizeToolResult(
        await app.callServerTool({
          name: "list_orders",
          arguments: { ...input, cursor: view.page.nextCursor },
        }),
      );
      if (result.isError) {
        setLoadError(errorText(result, "Could not load more orders."));
        return;
      }
      const next = parseOrdersPage(result.structuredContent);
      if (!next) {
        setLoadError("The server returned an unreadable page of orders.");
        return;
      }
      setView((current) => {
        if (current.kind !== "ready") return { kind: "ready", page: next };
        const seen = new Set(current.page.orders.map((order) => order.order_id));
        return {
          kind: "ready",
          page: {
            orders: [
              ...current.page.orders,
              ...next.orders.filter((order) => !seen.has(order.order_id)),
            ],
            nextCursor: next.nextCursor,
            summary: next.summary,
          },
        };
      });
    } catch (caught) {
      setLoadError(
        caught instanceof Error
          ? `Could not load more orders: ${caught.message}`
          : "Could not load more orders. Try again.",
      );
    } finally {
      setLoadingMore(false);
    }
  }

  const style = safeAreaStyle(hostContext);

  if (error) {
    return (
      <WidgetShell title="Orders" style={style}>
        <Notice kind="error">Could not connect to the chat host: {error.message}</Notice>
      </WidgetShell>
    );
  }

  const orders = view.kind === "ready" ? view.page.orders : [];
  const amounts = orders.map((order) => Number(order.total));
  const totalText =
    orders.length > 0 && amounts.every((amount) => Number.isFinite(amount))
      ? formatAmount(amounts.reduce((sum, amount) => sum + amount, 0))
      : null;

  return (
    <WidgetShell
      title="Orders"
      subtitle={
        orders.length > 0
          ? `${orders.length} order${orders.length === 1 ? "" : "s"} shown${
              totalText ? ` · ${totalText} total` : ""
            }`
          : "Newest first"
      }
      style={style}
    >
      {view.kind === "waiting" ? (
        <Notice>
          {isConnected ? "Waiting for the orders result…" : "Connecting to the chat host…"}
        </Notice>
      ) : null}

      {view.kind === "error" ? <Notice kind="error">{view.message}</Notice> : null}

      {view.kind === "ready" && orders.length === 0 ? (
        <Notice kind="empty">{view.page.summary || "No orders match."}</Notice>
      ) : null}

      {orders.length > 0 ? (
        <div className="table-wrap">
          <table>
            <caption className="sr-only">Orders for your company</caption>
            <thead>
              <tr>
                <th scope="col">Order</th>
                <th scope="col">Date</th>
                <th scope="col">Customer</th>
                <th scope="col">City</th>
                <th scope="col" className="num">
                  Items
                </th>
                <th scope="col" className="num">
                  Total
                </th>
              </tr>
            </thead>
            <tbody>
              {orders.map((order) => (
                <tr key={order.order_id}>
                  <td>{order.order_id}</td>
                  <td>{order.ordered_at}</td>
                  <td>{order.customer}</td>
                  <td>{order.city}</td>
                  <td className="num">
                    {Number.isFinite(order.items) ? order.items : formatCell(order.items)}
                  </td>
                  <td className="num">{formatAmount(order.total)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}

      {loadError ? <Notice kind="error">{loadError}</Notice> : null}

      {view.kind === "ready" && view.page.nextCursor ? (
        <div className="actions">
          <button type="button" onClick={loadMore} disabled={loadingMore || !app}>
            {loadingMore ? "Loading…" : "Load more orders"}
          </button>
        </div>
      ) : null}
    </WidgetShell>
  );
}

const root = document.getElementById("root");
if (root) createRoot(root).render(<OrdersTable />);
