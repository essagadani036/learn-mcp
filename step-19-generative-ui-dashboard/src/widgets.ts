import {
  EXTENSION_ID,
  registerAppResource,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { WIDGET_HTML } from "./widgets.generated";

// UI resources the server serves to MCP Apps hosts. Each one is a React
// widget built into a single self-contained HTML file (scripts/build-widgets.mjs).
// Tools point at these URIs with `_meta.ui.resourceUri`, and the host renders
// the matching resource in a sandboxed iframe beside the tool result.
//
// Every widget is additive: the same tools still return a short text summary
// and structuredContent, so clients without MCP Apps support keep working.

export const WIDGET_URIS = {
  ordersTable: "ui://stockroom/orders-table.html",
  salesChart: "ui://stockroom/sales-chart.html",
  orderForm: "ui://stockroom/order-form.html",
  taskStatus: "ui://stockroom/task-status.html",
  dashboard: "ui://stockroom/dashboard.html",
} as const;

const WIDGETS = [
  {
    key: "orders-table",
    name: "Orders table",
    uri: WIDGET_URIS.ordersTable,
    description:
      "Interactive table of the signed-in company's orders, rendered in chat for list_orders results.",
  },
  {
    key: "sales-chart",
    name: "Sales chart",
    uri: WIDGET_URIS.salesChart,
    description:
      "Interactive bar chart of the signed-in company's sales summary, rendered in chat for get_sales_summary results.",
  },
  {
    key: "order-form",
    name: "Order form",
    uri: WIDGET_URIS.orderForm,
    description:
      "Interactive order-entry form for the signed-in company. Submitting it calls create_order back through the host.",
  },
  {
    key: "task-status",
    name: "Task status",
    uri: WIDGET_URIS.taskStatus,
    description:
      "Progress of a sales report MCP task and, once published, its short summary, with a refresh button.",
  },
  {
    key: "dashboard",
    name: "Sales dashboard",
    uri: WIDGET_URIS.dashboard,
    description:
      "The intent-driven sales dashboard: a composed screen of KPI cards, a chart, tables, a report, the draft order, an import's progress and a quick order form, chosen by the model and filled by the server.",
  },
] as const satisfies ReadonlyArray<{
  key: keyof typeof WIDGET_HTML;
  name: string;
  uri: string;
  description: string;
}>;

// Registers the ui:// resources with the MCP Apps MIME type. The HTML is
// already inlined, so no CSP domains are declared: the widget needs no network
// access of its own and talks to the server only through host messaging.
export function registerWidgetResources(server: McpServer): void {
  // Extensions are negotiated: the host only uses MCP Apps if the server also
  // declares it in the server/discover capabilities. Without this line Claude
  // shows the tools' text results and never renders a widget.
  server.server.registerCapabilities({
    extensions: { [EXTENSION_ID]: {} },
  });

  for (const widget of WIDGETS) {
    registerAppResource(
      server,
      widget.name,
      widget.uri,
      { description: widget.description },
      async (uri) => ({
        contents: [
          {
            uri: uri.href,
            mimeType: RESOURCE_MIME_TYPE,
            text: WIDGET_HTML[widget.key],
          },
        ],
      }),
    );
  }
}
