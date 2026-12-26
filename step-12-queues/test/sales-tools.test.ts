import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { withDb } from "../src/db/client";
import { QUESTION_NAMES } from "../src/sales/questions";
import { copyDemoData } from "../scripts/lib/seed";
import { connectNewUser, type TestUser } from "./auth-helper";
import { type McpReply, mcpHttpRequest } from "./mcp-client";

// The three read-only sales tools, called over /mcp exactly as Claude would,
// against this run's throwaway Neon branch. Seller's company gets a copy of
// the demo data; Empty's company gets nothing. Every answer must come from the
// caller's own company only.

async function callAs(user: TestUser, name: string, args: Record<string, unknown>): Promise<McpReply> {
  const response = await exports.default.fetch(mcpHttpRequest("tools/call", { name, arguments: args }, 1, user.token));
  return (await response.json()) as McpReply;
}

async function companyOf(user: TestUser): Promise<string> {
  const row = await env.AUTH_DB.prepare("SELECT organizationId FROM member WHERE userId = ?").bind(user.userId).first<{ organizationId: string }>();
  return row!.organizationId;
}

type Rows = Record<string, string | number | null>[];
const rowsOf = (reply: McpReply) => reply.result?.structuredContent?.rows as Rows;

let seller: TestUser;
let empty: TestUser;

beforeAll(async () => {
  seller = await connectNewUser("Seller");
  empty = await connectNewUser("Empty");
  await withDb(env.OWNER_DATABASE_URL, (db) => companyOf(seller).then((orgId) => copyDemoData(db, orgId)));
});

describe("answer_business_question", () => {
  it("answers every one of the ten questions without an error", async () => {
    expect(QUESTION_NAMES).toHaveLength(10);
    // All at once: each call opens its own Neon connection, which takes a
    // second or two from a laptop, so ten in a row would be slow.
    const replies = await Promise.all(QUESTION_NAMES.map((question) => callAs(seller, "answer_business_question", { question })));
    replies.forEach((reply, i) => {
      expect(reply.result?.isError, QUESTION_NAMES[i]).toBeUndefined();
      expect(Array.isArray(rowsOf(reply)), QUESTION_NAMES[i]).toBe(true);
    });
  });

  it("gives the same totals as the spreadsheet for the seeded company", async () => {
    const reply = await callAs(seller, "answer_business_question", { question: "sales_summary" });
    expect(rowsOf(reply)).toEqual([{ revenue: 3232190, orders: 184, customers: 13, units: 1094, average_order_value: 17566.25 }]);
  });

  it("ranks best customers and applies the limit, saying when there are more", async () => {
    const reply = await callAs(seller, "answer_business_question", { question: "best_customers", limit: 2 });
    expect(rowsOf(reply).map((r) => r.customer)).toEqual(["Faisal Tech Store", "Jinnah Market Mart"]);
    expect(reply.result?.structuredContent?.truncated).toBe(true);
    expect(reply.result?.content[0]?.text).toContain("More rows exist");
  });

  it("filters by date range", async () => {
    const reply = await callAs(seller, "answer_business_question", { question: "sales_summary", from: "2026-03-01", to: "2026-03-31" });
    expect(rowsOf(reply)[0]).toMatchObject({ orders: 15, revenue: 236300 });
  });

  it("finds the mouse sold at two prices (the copy on purpose at work)", async () => {
    const reply = await callAs(seller, "answer_business_question", { question: "price_changes" });
    expect(rowsOf(reply)).toEqual([{ product: "Wireless Mouse", list_price: 1980, lowest_paid: 1800, highest_paid: 1980, order_lines: 16 }]);
  });

  it("refuses a from date after the to date with a fix the model can apply", async () => {
    const reply = await callAs(seller, "answer_business_question", { question: "monthly_revenue", from: "2026-05-01", to: "2026-01-01" });
    expect(reply.result?.isError).toBe(true);
    expect(reply.result?.content[0]?.text).toContain("Swap them");
  });

  it("refuses a date that doesn't exist instead of rolling it over", async () => {
    const reply = await callAs(seller, "answer_business_question", { question: "sales_summary", from: "2026-02-31" });
    expect(reply.result?.isError ?? reply.error !== undefined).toBe(true);
    expect(JSON.stringify(reply)).toContain("isn't a real calendar date");
  });

  it("accepts only a named question, never SQL", async () => {
    const reply = await callAs(seller, "answer_business_question", { question: "SELECT * FROM customers" });
    expect(reply.result?.isError ?? reply.error !== undefined).toBe(true);
    const extra = await callAs(seller, "answer_business_question", { question: "sales_summary", sql: "DROP TABLE orders" });
    // Unknown fields are ignored, never run: the answer is the normal summary.
    expect(rowsOf(extra)[0]).toMatchObject({ orders: 184 });
  });
});

describe("tenant isolation", () => {
  it("shows another company nothing from the seeded one", async () => {
    const summary = await callAs(empty, "answer_business_question", { question: "sales_summary" });
    expect(rowsOf(summary)).toEqual([{ revenue: 0, orders: 0, customers: 0, units: 0, average_order_value: 0 }]);
    const others = QUESTION_NAMES.filter((q) => q !== "sales_summary");
    const replies = await Promise.all(others.map((question) => callAs(empty, "answer_business_question", { question })));
    replies.forEach((reply, i) => expect(rowsOf(reply), others[i]).toEqual([]));
  });

  it("counts only the caller's own rows in describe_schema", async () => {
    const tables = (r: McpReply) => r.result?.structuredContent?.tables as { name: string; rowsInYourCompany: number }[];
    const mine = tables(await callAs(seller, "describe_schema", {}));
    const theirs = tables(await callAs(empty, "describe_schema", {}));
    expect(mine.find((t) => t.name === "orders")?.rowsInYourCompany).toBe(184);
    expect(theirs.every((t) => t.rowsInYourCompany === 0)).toBe(true);
  });
});

describe("describe_schema", () => {
  it("lists the five tables with their keys, read from the live database", async () => {
    const reply = await callAs(seller, "describe_schema", {});
    const tables = reply.result?.structuredContent?.tables as { name: string; constraints: string[]; columns: { name: string }[] }[];
    expect(tables.map((t) => t.name)).toEqual(["categories", "customers", "products", "orders", "order_items"]);
    const orders = tables.find((t) => t.name === "orders")!;
    expect(orders.constraints).toContain("PRIMARY KEY (org_id, order_id)");
    expect(orders.constraints).toContain("FOREIGN KEY (org_id, customer_id) REFERENCES customers(org_id, customer_id)");
    expect(reply.result?.content[0]?.text).toContain("copy of the price at the time of sale");
  });
});

describe("compare_designs", () => {
  it("shows the two cities in the sheet and the one in the database", async () => {
    const reply = await callAs(seller, "compare_designs", { comparison: "customer_cities" });
    const text = reply.result?.content[0]?.text ?? "";
    expect(text).toContain("Ayesha Traders has 2 cities in the sheet (Islamabad, Lahore); the database stores one: Islamabad.");
    expect(text).toContain("Update anomaly");
  });

  it("shows revenue the sheet can't add up because of list cells", async () => {
    const reply = await callAs(seller, "compare_designs", { comparison: "total_revenue" });
    expect(reply.result?.structuredContent?.spreadsheet).toMatchObject({ rows_that_cannot_be_summed: 3, those_orders: ["SO-0181", "SO-0182", "SO-0183"] });
    expect(reply.result?.structuredContent?.normalized).toEqual({ revenue: 3232190 });
  });

  it("shows list cells posing as products", async () => {
    const reply = await callAs(seller, "compare_designs", { comparison: "product_catalogue" });
    expect(reply.result?.structuredContent?.spreadsheet).toMatchObject({ distinct_product_values: 16 });
    expect(reply.result?.structuredContent?.normalized).toMatchObject({ products: 13 });
  });
});
