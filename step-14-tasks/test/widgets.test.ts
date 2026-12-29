import { env } from "cloudflare:workers";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { beforeAll, describe, expect, it } from "vitest";
import { withDb } from "../src/db/client";
import { WIDGET_URIS } from "../src/widgets/resources";
import { copyDemoData } from "../scripts/lib/seed";
import { connectNewUser } from "./auth-helper";
import { mcpRequest, useToken } from "./mcp-client";

// The MCP Apps widgets (step 09) as a host sees them: listed as resources,
// and each read back as one self-contained HTML file with the MCP Apps MIME
// type, which is what makes Claude and ChatGPT render it as a widget.
// Cross-company checks are in test/tenancy/cross-tenant.test.ts.

const uris = Object.values(WIDGET_URIS);

// A company with the demo data (products, customers, orders), so the widget
// tools have something to show. Every call below is made as its admin.
beforeAll(async () => {
  const seller = await connectNewUser("Widget Seller");
  const row = await env.AUTH_DB.prepare("SELECT organizationId FROM member WHERE userId = ?")
    .bind(seller.userId)
    .first<{ organizationId: string }>();
  await withDb(env.OWNER_DATABASE_URL, (db) => copyDemoData(db, row!.organizationId));
  useToken(seller.token);
});

describe("widget resources", () => {
  it("lists the four widgets with the MCP Apps MIME type", async () => {
    const { status, body } = await mcpRequest("resources/list", {});
    expect(status).toBe(200);
    const resources = body.result?.resources ?? [];
    expect(resources.map((r) => r.uri).sort()).toEqual([...uris].sort());
    for (const resource of resources) {
      expect(resource.mimeType, resource.uri).toBe(RESOURCE_MIME_TYPE);
      expect(resource.title, resource.uri).toBeTruthy();
    }
  });

  it.each(uris)("serves %s as one self-contained HTML file", async (uri) => {
    const { body } = await mcpRequest("resources/read", { uri });
    const [content] = body.result?.contents ?? [];
    expect(content).toMatchObject({ uri, mimeType: RESOURCE_MIME_TYPE });
    const html = content!.text ?? "";
    expect(html).toMatch(/^<!doctype html>/i);
    // The React bundle is inlined. A widget that loads a script or stylesheet
    // from elsewhere renders blank, because the host's iframe blocks it.
    expect(html).toMatch(/<script type="module"[^>]*>[\s\S]{1000,}<\/script>/);
    expect(html).not.toMatch(/<script[^>]+\ssrc=|<link[^>]+rel="stylesheet"/i);
  });

  it("links list_orders to the OrdersTable widget, and still returns text for hosts without widgets", async () => {
    const { body } = await mcpRequest("tools/list", {});
    const tools = (body.result?.tools ?? []) as { name: string; _meta?: { ui?: { resourceUri?: string } } }[];
    const listOrders = tools.find((t) => t.name === "list_orders");
    expect(listOrders?._meta?.ui?.resourceUri).toBe(WIDGET_URIS.ordersTable);
    // A host that doesn't render widgets shows the text, so it must still
    // carry the orders, and the widget reads the structured page.
    const { body: call } = await mcpRequest("tools/call", { name: "list_orders", arguments: { limit: 2 } });
    expect(call.result?.isError).toBeFalsy();
    expect(call.result?.content[0]?.text).toMatch(/orders match/);
    expect(call.result?.structuredContent).toMatchObject({ orders: expect.any(Array), matching_orders: expect.any(Number) });
  });

  it("links get_sales_summary to the chart and start_order to the form", async () => {
    const { body } = await mcpRequest("tools/list", {});
    const tools = (body.result?.tools ?? []) as { name: string; annotations?: Record<string, boolean>; _meta?: { ui?: { resourceUri?: string } } }[];
    const byName = new Map(tools.map((t) => [t.name, t]));
    expect(byName.get("get_sales_summary")?._meta?.ui?.resourceUri).toBe(WIDGET_URIS.salesChart);
    expect(byName.get("start_order")?._meta?.ui?.resourceUri).toBe(WIDGET_URIS.orderForm);
    // Opening the form writes nothing; only create_order writes, and it has no widget of its own.
    expect(byName.get("start_order")?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(byName.get("create_order")?._meta?.ui).toBeUndefined();
  });

  it("links get_report_status to the status view, and keeps generate_sales_report without one so that it can be a task", async () => {
    const { body } = await mcpRequest("tools/list", {});
    const tools = (body.result?.tools ?? []) as { name: string; _meta?: { ui?: { resourceUri?: string } } }[];
    const uriOf = (name: string) => tools.find((t) => t.name === name)?._meta?.ui?.resourceUri;
    expect(uriOf("get_report_status")).toBe(WIDGET_URIS.taskStatus);
    expect(tools.some((t) => t.name === "generate_sales_report")).toBe(true);
    expect(uriOf("generate_sales_report")).toBeUndefined();
  });

  it("gives the form the company's products and customers, small, and records nothing", async () => {
    const before = await mcpRequest("tools/call", { name: "list_orders", arguments: { limit: 1 } });
    const { body } = await mcpRequest("tools/call", { name: "start_order", arguments: { customer: "someone" } });
    expect(body.result?.isError).toBeFalsy();
    const form = body.result?.structuredContent as { products: { name: string; list_price: number }[]; customers: { email: string }[] };
    expect(form.products.length).toBeGreaterThan(0);
    expect(form.products.length).toBeLessThanOrEqual(50);
    expect(form.customers.length).toBeLessThanOrEqual(20);
    // A small payload: the widget and the model both receive it.
    expect(JSON.stringify(body.result).length).toBeLessThan(16_000);
    const after = await mcpRequest("tools/call", { name: "list_orders", arguments: { limit: 1 } });
    expect(after.body.result?.structuredContent?.matching_orders).toBe(before.body.result?.structuredContent?.matching_orders);
  });

  it("records an order the way the form does: start_order's choices, then create_order", async () => {
    // What the widget does through the host: pick from start_order, then call create_order.
    const opened = await mcpRequest("tools/call", { name: "start_order", arguments: {} });
    const form = opened.body.result?.structuredContent as { products: { name: string }[]; customers: { email: string }[] };
    // If start_order failed, show its error rather than "undefined (reading 'customers')".
    expect(form, JSON.stringify(opened.body)).toBeDefined();
    const { body } = await mcpRequest("tools/call", {
      name: "create_order",
      arguments: { customer: form.customers[0]!.email, items: [{ product: form.products[0]!.name, quantity: 2 }] },
    });
    expect(body.result?.isError, body.result?.content[0]?.text).toBeFalsy();
    expect(body.result?.structuredContent).toMatchObject({ order_no: expect.stringMatching(/^SO-/), lines: [{ product: form.products[0]!.name, quantity: 2 }] });
  });

  it("describes each widget tool so the model can tell the table, chart and form apart", async () => {
    const { body } = await mcpRequest("tools/list", {});
    const tools = (body.result?.tools ?? []) as { name: string; description?: string }[];
    const describe = (name: string) => tools.find((t) => t.name === name)?.description ?? "";
    // Each names what the user will see, and points to the other two for the
    // requests it isn't for, so a request for a chart doesn't open a table.
    expect(describe("list_orders")).toMatch(/ORDERS TABLE/);
    expect(describe("list_orders")).toMatch(/get_sales_summary/);
    expect(describe("list_orders")).toMatch(/start_order/);
    expect(describe("get_sales_summary")).toMatch(/SALES CHART/);
    expect(describe("get_sales_summary")).toMatch(/list_orders/);
    expect(describe("start_order")).toMatch(/ORDER FORM/);
    expect(describe("start_order")).toMatch(/list_orders/);
    // The text-only tools send chart and table requests to the widget tools.
    expect(describe("create_order")).toMatch(/start_order/);
    expect(describe("answer_business_question")).toMatch(/get_sales_summary/);
    // Every description is read on every request, so keep them short.
    for (const name of ["list_orders", "get_sales_summary", "start_order", "create_order", "add_to_draft", "view_draft", "clear_draft", "submit_draft", "bulk_import_orders", "get_import_status", "generate_sales_report", "start_sales_report", "get_report_status", "approve_report"]) {
      expect(describe(name).length, name).toBeLessThan(1_000);
    }
  });

  it("answers a widget URI that doesn't exist with an error, not someone else's widget", async () => {
    const { body } = await mcpRequest("resources/read", { uri: "ui://stockroom/orders-table.v0.html" });
    expect(body.result?.contents ?? []).toEqual([]);
    expect(body.error).toBeDefined();
  });
});
