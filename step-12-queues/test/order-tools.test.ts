import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { withDb } from "../src/db/client";
import { NO_SUCH_CUSTOMER, NO_SUCH_PRODUCT } from "../src/tools/create-order";
import { copyDemoData } from "../scripts/lib/seed";
import { connectNewUser, type TestUser } from "./auth-helper";
import { type McpReply, mcpHttpRequest } from "./mcp-client";

// list_orders, get_sales_summary and create_order, called over /mcp as
// Claude would, through the HYPERDRIVE binding as the connector role, on this
// run's throwaway Neon branch. Seller's company gets the demo data (184
// orders); Empty's company gets nothing.

async function callAs(user: TestUser, name: string, args: Record<string, unknown>): Promise<McpReply> {
  const response = await exports.default.fetch(mcpHttpRequest("tools/call", { name, arguments: args }, 1, user.token));
  return (await response.json()) as McpReply;
}

async function companyOf(user: TestUser): Promise<string> {
  const row = await env.AUTH_DB.prepare("SELECT organizationId FROM member WHERE userId = ?").bind(user.userId).first<{ organizationId: string }>();
  return row!.organizationId;
}

const data = (reply: McpReply) => reply.result?.structuredContent as Record<string, any>; // any: each test reads only the fields it checks
const errorText = (reply: McpReply) => (reply.result?.isError ? reply.result.content[0]?.text : undefined);

async function orderCount(orgId: string): Promise<number> {
  return withDb(env.OWNER_DATABASE_URL, async (db) => {
    const { rows } = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgId]);
    return rows[0]!.n;
  });
}

let seller: TestUser;
let empty: TestUser;
let sellerOrg: string;

beforeAll(async () => {
  [seller, empty] = await Promise.all([connectNewUser("Order Seller"), connectNewUser("Order Empty")]);
  sellerOrg = await companyOf(seller);
  await withDb(env.OWNER_DATABASE_URL, (db) => copyDemoData(db, sellerOrg));
});

describe("list_orders", () => {
  // Paging all 184 orders takes 4 calls, each a new connection.
  it("pages through every order exactly once, newest first", async () => {
    const seen: string[] = [];
    let cursor: string | undefined;
    let previous = "9999-12-31";
    do {
      const page = data(await callAs(seller, "list_orders", { limit: 50, ...(cursor && { cursor }) }));
      expect(page.matching_orders).toBe(184);
      for (const order of page.orders) {
        expect(order.order_date <= previous).toBe(true);
        previous = order.order_date;
        seen.push(order.order_no);
      }
      cursor = page.next_cursor ?? undefined;
    } while (cursor);
    expect(seen).toHaveLength(184);
    expect(new Set(seen).size).toBe(184);
  }, 180_000);

  it("filters by customer, product and dates, and reports the matching total", async () => {
    const ayesha = data(await callAs(seller, "list_orders", { customer: "ayesha" }));
    expect(ayesha.matching_orders).toBeGreaterThan(0);
    expect(ayesha.orders.every((o: { customer: string }) => o.customer === "Ayesha Traders")).toBe(true);

    const webcam = data(await callAs(seller, "list_orders", { product: "Webcam" }));
    expect(webcam.matching_orders).toBeGreaterThan(0);
    expect(webcam.matching_orders).toBeLessThan(184);

    const march = data(await callAs(seller, "list_orders", { from: "2026-03-01", to: "2026-03-31", limit: 50 }));
    expect(march.orders.every((o: { order_date: string }) => o.order_date.startsWith("2026-03"))).toBe(true);
    expect(march.matching_total).toBeGreaterThan(0);
  });

  it("matches % and _ literally instead of as wildcards", async () => {
    expect(data(await callAs(seller, "list_orders", { customer: "%" })).matching_orders).toBe(0);
  });

  it("refuses a cursor it didn't make, with a way out", async () => {
    expect(errorText(await callAs(seller, "list_orders", { cursor: "not-a-cursor" }))).toMatch(/without a cursor/);
  });

  it("shows another company none of the seeded orders", async () => {
    const page = data(await callAs(empty, "list_orders", {}));
    expect(page).toMatchObject({ orders: [], matching_orders: 0, matching_total: 0, next_cursor: null });
  });
});

describe("get_sales_summary", () => {
  it("agrees with answer_business_question, and its months add up to the total", async () => {
    const summary = data(await callAs(seller, "get_sales_summary", { group_by: "month", limit: 50 }));
    const answer = data(await callAs(seller, "answer_business_question", { question: "sales_summary" }));
    expect(summary.totals.revenue).toBe(answer.rows[0].revenue);
    const months = summary.groups.reduce((sum: number, g: { revenue: number }) => sum + g.revenue, 0);
    expect(months).toBeCloseTo(summary.totals.revenue, 2);
  });

  it("groups by product and by customer, largest first, and says when there are more", async () => {
    const products = data(await callAs(seller, "get_sales_summary", { group_by: "product", limit: 3 }));
    expect(products.groups).toHaveLength(3);
    expect(products.groups[0].revenue).toBeGreaterThanOrEqual(products.groups[1].revenue);
    expect(products.truncated).toBe(true);
    const customers = data(await callAs(seller, "get_sales_summary", { group_by: "customer" }));
    expect(customers.groups[0]).toHaveProperty("customer");
  });

  it("shows another company zeros", async () => {
    const summary = data(await callAs(empty, "get_sales_summary", { group_by: "customer" }));
    expect(summary.totals.orders).toBe(0);
    expect(summary.groups).toEqual([]);
  });
});

describe("create_order", () => {
  // Two products from the demo catalogue with their current list prices,
  // read as the owner in one connection (each new connection to Neon costs
  // about 1.7 s from a laptop, so these tests open as few as they can).
  async function someProducts(): Promise<{ name: string; price: number }[]> {
    return withDb(env.OWNER_DATABASE_URL, async (db) => {
      const { rows } = await db.query<{ name: string; price: number }>(
        "SELECT name, list_price::float8 AS price FROM products WHERE org_id = $1 ORDER BY name LIMIT 2",
        [sellerOrg],
      );
      return rows;
    });
  }

  it("records the order and its lines at today's list price, with the next order number", async () => {
    const [first, second] = await someProducts();
    const before = await orderCount(sellerOrg);
    const reply = await callAs(seller, "create_order", {
      customer: "orders@ayeshatraders.pk",
      items: [
        { product: first!.name, quantity: 2 },
        { product: second!.name.toUpperCase(), quantity: 1 },
      ],
    });
    const order = data(reply);
    expect(reply.result?.isError).toBeFalsy();
    expect(order.customer).toBe("Ayesha Traders");
    expect(order.order_no).toMatch(/^SO-\d{4,}$/);
    expect(order.lines[0].unit_price).toBe(first!.price);
    expect(order.total).toBeCloseTo(2 * first!.price + second!.price, 2);
    expect(await orderCount(sellerOrg)).toBe(before + 1);

    // It is the newest order now.
    const newest = data(await callAs(seller, "list_orders", { limit: 1 })).orders[0];
    expect(newest.order_no).toBe(order.order_no);
  }, 180_000);

  it("gives each of several orders made at the same moment its own number", async () => {
    const [first] = await someProducts();
    const replies = await Promise.all(
      [1, 2, 3].map(() => callAs(seller, "create_order", { customer: "Ayesha Traders", items: [{ product: first!.name, quantity: 1 }] })),
    );
    const numbers = replies.map((r) => data(r).order_no);
    expect(new Set(numbers).size).toBe(3);
  }, 180_000);

  it("writes nothing when one product doesn't exist, because it's one transaction", async () => {
    const [first] = await someProducts();
    const before = await orderCount(sellerOrg);
    const reply = await callAs(seller, "create_order", {
      customer: "Ayesha Traders",
      items: [
        { product: first!.name, quantity: 1 },
        { product: "Flux Capacitor", quantity: 1 },
      ],
    });
    expect(errorText(reply)).toBe(NO_SUCH_PRODUCT);
    expect(await orderCount(sellerOrg)).toBe(before);
  }, 180_000);

  it("answers the same whether a customer is missing or belongs to another company", async () => {
    const missing = await callAs(seller, "create_order", { customer: "Nobody Ltd", items: [{ product: "x", quantity: 1 }] });
    // Ayesha Traders exists, but only in Seller's company.
    const elsewhere = await callAs(empty, "create_order", { customer: "Ayesha Traders", items: [{ product: "x", quantity: 1 }] });
    expect(errorText(missing)).toBe(NO_SUCH_CUSTOMER);
    expect(errorText(elsewhere)).toBe(NO_SUCH_CUSTOMER);
  });

  it("refuses repeated products, a future date and an empty order before touching the database", async () => {
    const repeated = await callAs(seller, "create_order", {
      customer: "Ayesha Traders",
      items: [
        { product: "Mouse", quantity: 1 },
        { product: "mouse", quantity: 2 },
      ],
    });
    expect(errorText(repeated)).toMatch(/once/);
    const future = await callAs(seller, "create_order", { customer: "Ayesha Traders", items: [{ product: "Mouse", quantity: 1 }], order_date: "2999-01-01" });
    expect(errorText(future)).toMatch(/future/);
    const none = await callAs(seller, "create_order", { customer: "Ayesha Traders", items: [] });
    expect(errorText(none)).toMatch(/at least one product/);
  });
});
