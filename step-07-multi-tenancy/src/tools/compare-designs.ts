import type { McpServer } from "@modelcontextprotocol/server";
import type pg from "pg";
import { z } from "zod";
import type { TenantContext } from "../tenant/context";
import type { Db } from "../db/client";
import { databaseError } from "./errors";

// Runs the same question against the old flat spreadsheet
// (staging.flat_sales, the sample import) and the normalized tables of the
// caller's company, and reports where the flat design gives a wrong, unclear
// or impossible answer. A teaching tool: it shows WHY the data was normalized.
//
// staging.flat_sales has no org_id: it is the demo sample data as it was
// imported, the same for everyone, and holds no real company's sales. The
// normalized side is always the caller's own company.

type Cell = string | number | null;
interface Comparison {
  title: string;
  anomaly: string;
  run: (db: pg.Client, orgId: string) => Promise<{
    spreadsheet: Record<string, Cell | Cell[]>;
    normalized: Record<string, Cell | Cell[]>;
    differences: string[];
  }>;
}

const COMPARISONS = {
  customer_cities: {
    title: "Where is each customer?",
    anomaly:
      "Update anomaly: the city is typed on every order row, so when a customer moved only some rows were changed " +
      "and the sheet now gives two cities. Normalized, the city is one column of one customer row.",
    async run(db, orgId) {
      const flat = await db.query<{ customer: string; cities: string[] }>(
        `SELECT customer_name AS customer, array_agg(DISTINCT customer_city ORDER BY customer_city) AS cities
           FROM staging.flat_sales GROUP BY customer_name HAVING count(DISTINCT customer_city) > 1 ORDER BY 1`,
      );
      const names = flat.rows.map((r) => r.customer);
      const normalized = await db.query<{ customer: string; city: string }>(
        "SELECT name AS customer, city FROM customers WHERE org_id = $1 AND name = ANY($2) ORDER BY name",
        [orgId, names],
      );
      return {
        spreadsheet: { customers_with_more_than_one_city: flat.rows.map((r) => `${r.customer}: ${r.cities.join(" or ")}`) },
        normalized: { their_city: normalized.rows.map((r) => `${r.customer}: ${r.city}`) },
        differences: flat.rows.map((r) => {
          const fixed = normalized.rows.find((n) => n.customer === r.customer);
          return `${r.customer} has ${r.cities.length} cities in the sheet (${r.cities.join(", ")}); ` +
            (fixed ? `the database stores one: ${fixed.city}.` : "this company has no such customer.");
        }),
      };
    },
  },
  total_revenue: {
    title: "What is total revenue?",
    anomaly:
      "1NF violation: some rows hold several products, prices and quantities in one cell (\"A; B\"), " +
      "so a SUM over the sheet must skip them or fail. Normalized, every order line is its own row with numeric columns.",
    async run(db, orgId) {
      const flat = await db.query<{ summable: number; skipped_rows: number; skipped_orders: string[] }>(
        `SELECT round(coalesce(sum(unit_price::numeric * quantity::int) FILTER (WHERE unit_price NOT LIKE '%;%'), 0), 2)::float8 AS summable,
                count(*) FILTER (WHERE unit_price LIKE '%;%')::int AS skipped_rows,
                coalesce(array_agg(order_no ORDER BY order_no) FILTER (WHERE unit_price LIKE '%;%'), '{}') AS skipped_orders
           FROM staging.flat_sales`,
      );
      const normalized = await db.query<{ revenue: number }>(
        "SELECT round(coalesce(sum(quantity * unit_price), 0), 2)::float8 AS revenue FROM order_items WHERE org_id = $1",
        [orgId],
      );
      const f = flat.rows[0]!;
      const revenue = normalized.rows[0]?.revenue ?? 0;
      return {
        spreadsheet: { revenue_from_rows_that_can_be_summed: f.summable, rows_that_cannot_be_summed: f.skipped_rows, those_orders: f.skipped_orders },
        normalized: { revenue },
        differences: [
          `The sheet can only sum ${f.summable} PKR: ${f.skipped_rows} rows (${f.skipped_orders.join(", ")}) hide several prices in one cell.`,
          revenue > 0
            ? `The database sums every line: ${revenue} PKR, ${Math.round((revenue - f.summable) * 100) / 100} PKR more.`
            : "This company has no sales in the database yet.",
        ],
      };
    },
  },
  product_catalogue: {
    title: "What products do we sell?",
    anomaly:
      "Insert and 1NF problems: a product exists in the sheet only once someone orders it, and cells like " +
      "\"Keyboard; Laptop Stand\" look like products that don't exist. Normalized, products is its own table.",
    async run(db, orgId) {
      const flat = await db.query<{ product_values: number; list_cells: string[] }>(
        `SELECT count(DISTINCT product_name)::int AS product_values,
                coalesce(array_agg(DISTINCT product_name) FILTER (WHERE product_name LIKE '%;%'), '{}') AS list_cells
           FROM staging.flat_sales`,
      );
      const normalized = await db.query<{ products: number; never_sold: string[] }>(
        `SELECT count(*)::int AS products,
                coalesce(array_agg(p.name ORDER BY p.name) FILTER (
                  WHERE NOT EXISTS (SELECT 1 FROM order_items oi WHERE oi.org_id = p.org_id AND oi.product_id = p.product_id)
                ), '{}') AS never_sold
           FROM products p WHERE p.org_id = $1`,
        [orgId],
      );
      const f = flat.rows[0]!;
      const n = normalized.rows[0]!;
      return {
        spreadsheet: { distinct_product_values: f.product_values, values_that_are_lists: f.list_cells },
        normalized: { products: n.products, products_never_sold: n.never_sold },
        differences: [
          `The sheet shows ${f.product_values} different "products", but ${f.list_cells.length} of them are lists of several products.`,
          `The database has ${n.products} products` +
            (n.never_sold.length > 0 ? `, including ${n.never_sold.length} never sold yet (impossible in the sheet).` : "."),
        ],
      };
    },
  },
} as const satisfies Record<string, Comparison>;

type ComparisonName = keyof typeof COMPARISONS;
const COMPARISON_NAMES = Object.keys(COMPARISONS) as [ComparisonName, ...ComparisonName[]];

const side = z.record(z.string(), z.union([z.string(), z.number(), z.null(), z.array(z.union([z.string(), z.number(), z.null()]))]));

export function registerCompareDesigns(server: McpServer, db: Db, ctx: TenantContext): void {
  server.registerTool(
    "compare_designs",
    {
      title: "Compare the spreadsheet with the normalized database",
      description:
        "Ask the same question of the old flat sales spreadsheet (the sample data as first imported) and of the user's " +
        "company's normalized tables, and show where the spreadsheet gets it wrong. Use it when the user asks why the data " +
        "was normalized, what was wrong with the spreadsheet, or why a customer had two cities. " +
        `Comparisons: ${COMPARISON_NAMES.map((n) => `${n} (${COMPARISONS[n].title})`).join(", ")}.`,
      inputSchema: z.object({
        comparison: z.enum(COMPARISON_NAMES).describe("Which question to ask of both designs."),
      }),
      outputSchema: z.object({
        comparison: z.enum(COMPARISON_NAMES),
        title: z.string(),
        spreadsheet: side,
        normalized: side,
        differences: z.array(z.string()),
        anomaly: z.string(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ comparison }) => {
      // Typed as the common Comparison shape, so each comparison's own result
      // fields fit the shared output schema.
      const { title, anomaly, run }: Comparison = COMPARISONS[comparison];
      try {
        const result = await db((client) => run(client, ctx.orgId));
        const text = `${title}\n${result.differences.map((d) => `- ${d}`).join("\n")}\nWhy: ${anomaly}`;
        return { content: [{ type: "text", text }], structuredContent: { comparison, title, ...result, anomaly } };
      } catch (error) {
        return databaseError(ctx, "compare_designs", error, "Try the same call again in a few seconds.");
      }
    },
  );
}
