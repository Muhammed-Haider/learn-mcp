import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "../tenant/context";
import type { Db } from "../db/client";
import { QUESTIONS } from "../sales/questions";
import { isoDate } from "./dates";
import { databaseError, toolError } from "./errors";
import { toTable } from "./table";
import { WIDGET_URIS } from "../widgets/resources";

// Totals for the caller's company, grouped by month, product or customer,
// plus the overall figures. It reuses the reviewed queries behind
// answer_business_question, so both tools always agree on the numbers.
const QUERY_FOR = {
  month: QUESTIONS.monthly_revenue,
  product: QUESTIONS.top_products,
  customer: QUESTIONS.best_customers,
} as const;

const cell = z.union([z.string(), z.number(), z.null()]);

export function registerGetSalesSummary(server: McpServer, db: Db, ctx: TenantContext): void {
  // Linked to the SalesChart widget (step 09): a host with MCP Apps draws the
  // groups as a chart; any other host shows the text summary below.
  registerAppTool(
    server,
    "get_sales_summary",
    {
      title: "Get a sales summary",
      description:
        "Show how the user's own company's sales are doing as a SALES CHART: overall revenue, orders, customers, " +
        "units and average order value, plus totals grouped by month (a trend line, oldest first), by product or by " +
        "customer (bars, largest first). Use it when the user asks for a chart or graph, how sales are going, a trend " +
        "over time, totals for a period, or which products or customers bring in the most: 'chart revenue by month', " +
        "'how were sales this quarter?', 'who are my top 5 customers?'. Optionally limit it to a date range. " +
        "Amounts are in the company's own currency (get_company_settings gives it). The chart shows every group, so reply with the main takeaway, not the numbers. " +
        "Not for looking at individual orders (use list_orders, which shows a table).",
      inputSchema: z.object({
        group_by: z.enum(["month", "product", "customer"]).describe("How to group the totals."),
        from: isoDate("from").optional().describe("First order date to include, as YYYY-MM-DD."),
        to: isoDate("to").optional().describe("Last order date to include, as YYYY-MM-DD."),
        limit: z
          .number()
          .int("The limit must be a whole number from 1 to 50.")
          .min(1, "The limit must be at least 1.")
          .max(50, "The limit can be at most 50.")
          .default(12)
          .describe("Most groups to return, from 1 to 50. Defaults to 12."),
      }),
      outputSchema: z.object({
        group_by: z.enum(["month", "product", "customer"]),
        from: z.string().nullable(),
        to: z.string().nullable(),
        totals: z.object({
          revenue: z.number(),
          orders: z.number(),
          customers: z.number(),
          units: z.number(),
          average_order_value: z.number(),
        }),
        groups: z.array(z.record(z.string(), cell)),
        truncated: z.boolean(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGET_URIS.salesChart } },
    },
    async ({ group_by, from, to, limit }) => {
      if (from && to && from > to) {
        return toolError(`The from date (${from}) is after the to date (${to}). Swap them and call again.`);
      }
      const params = (n: number) => [ctx.orgId, from ?? null, to ?? null, n];
      let totals: { revenue: number; orders: number; customers: number; units: number; average_order_value: number };
      let groups: Record<string, string | number | null>[];
      try {
        [totals, groups] = await db(async (client) => {
          const overall = (await client.query(QUESTIONS.sales_summary.sql, params(1))).rows[0];
          const grouped = (await client.query(QUERY_FOR[group_by].sql, params(limit + 1))).rows;
          return [overall, grouped] as const;
        });
      } catch (error) {
        return databaseError(ctx, "get_sales_summary", error, "Try the same call again in a few seconds.");
      }

      const truncated = groups.length > limit;
      groups = groups.slice(0, limit);
      const period = from || to ? ` (${from ?? "start"} to ${to ?? "today"})` : "";
      const text =
        totals.orders === 0
          ? `No sales for this company${period}.`
          : `Sales${period}: ${totals.revenue} PKR from ${totals.orders} orders by ${totals.customers} customers ` +
            `(${totals.units} units, average order ${totals.average_order_value} PKR).\nBy ${group_by}:\n${toTable(groups)}` +
            (truncated ? `\nMore ${group_by} groups exist: call again with a higher limit (at most 50).` : "");
      return {
        content: [{ type: "text", text }],
        structuredContent: { group_by, from: from ?? null, to: to ?? null, totals, groups, truncated },
      };
    },
  );
}
