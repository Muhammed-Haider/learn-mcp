import type { McpServer } from "@modelcontextprotocol/server";
import { RESOURCE_MIME_TYPE, registerAppResource } from "@modelcontextprotocol/ext-apps/server";
// Built by `npm run build:widgets` (scripts/build-widgets.ts) before dev, test
// and deploy. The Workers runtime has no file system, so Vite inlines each
// file into the Worker as a string at build time (?raw).
import orderFormHtml from "../../widgets/dist/order-form/index.html?raw";
import ordersTableHtml from "../../widgets/dist/orders-table/index.html?raw";
import salesChartHtml from "../../widgets/dist/sales-chart/index.html?raw";
import taskStatusHtml from "../../widgets/dist/task-status/index.html?raw";

// The widgets this server offers, as MCP Apps UI resources. A tool shows one
// by naming its URI in _meta.ui.resourceUri; the host then reads the resource
// and renders the HTML in a sandboxed iframe.
//
// The version in each URI (.v1) is there because hosts cache widgets hard
// (Claude Desktop until it restarts): when a widget changes in a way that
// matters, bump it to v2 here and in the tool, and every host fetches anew.
//
// These files are the same for every company and hold no company data, so
// they need no tenant scoping: data reaches a widget only in a tool result,
// which is resolved for the caller's company on every request.
export const WIDGET_URIS = {
  ordersTable: "ui://stockroom/orders-table.v1.html",
  salesChart: "ui://stockroom/sales-chart.v1.html",
  orderForm: "ui://stockroom/order-form.v1.html",
  taskStatus: "ui://stockroom/task-status.v1.html",
} as const;

const WIDGETS = [
  { name: "orders_table_widget", title: "Orders table", uri: WIDGET_URIS.ordersTable, html: ordersTableHtml,
    description: "Stockroom orders table, shown with list_orders: one page of individual orders, with Next and Previous." },
  { name: "sales_chart_widget", title: "Sales chart", uri: WIDGET_URIS.salesChart, html: salesChartHtml,
    description: "Stockroom sales chart, shown with get_sales_summary: totals, plus a trend line by month or bars by product or customer." },
  { name: "order_form_widget", title: "Order form", uri: WIDGET_URIS.orderForm, html: orderFormHtml,
    description: "Stockroom order form, shown with start_order: the user picks a customer and products and creates the order." },
  { name: "task_status_widget", title: "Report status", uri: WIDGET_URIS.taskStatus, html: taskStatusHtml,
    description: "Stockroom report status, shown with get_report_status: live progress while a sales report is built, then the report itself." },
];

export function registerWidgets(server: McpServer): void {
  for (const widget of WIDGETS) {
    registerAppResource(
      server,
      widget.name,
      widget.uri,
      { title: widget.title, description: widget.description, mimeType: RESOURCE_MIME_TYPE },
      // RESOURCE_MIME_TYPE ("text/html;profile=mcp-app") is what tells a host
      // to render the HTML as an interactive widget rather than show its source.
      async () => ({ contents: [{ uri: widget.uri, mimeType: RESOURCE_MIME_TYPE, text: widget.html }] }),
    );
  }
}
