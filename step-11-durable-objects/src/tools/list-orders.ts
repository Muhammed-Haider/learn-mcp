import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { type TenantContext, tenantObjectName } from "../tenant/context";
import type { Db } from "../db/client";
import { LIST_ORDERS_PAGE, LIST_ORDERS_TOTALS, likeSafe } from "../sales/orders";
import { isoDate, isRealDate } from "./dates";
import { databaseError, toolError } from "./errors";
import { toTable } from "./table";
import { WIDGET_URIS } from "../widgets/resources";

// Pages through the caller's orders, newest first, with optional filters.
// A page holds at most 50 orders, so a company with thousands of orders never
// floods the model's context; next_cursor fetches the next page.

// The cursor is the date and id of the last order on a page, plus a tag for
// the connection that made it, base64url-encoded so the model passes it back
// unchanged instead of editing it. The tag is a hash of the company and user
// (never the IDs themselves), and a cursor whose tag doesn't match the caller
// is refused (book lesson 18.12): a cursor copied from another company's or
// person's session is useless here. The company for the query still comes
// only from the token, so even a forged tag would find nothing of theirs.
const cursorSchema = z.object({
  d: z.string().refine(isRealDate),
  id: z.string().regex(/^\d{1,18}$/),
  t: z.string().regex(/^[0-9a-f]{16}$/),
});
type Cursor = z.infer<typeof cursorSchema>;

async function connectionTag(ctx: TenantContext): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`list_orders:${tenantObjectName(ctx)}`));
  return [...new Uint8Array(digest).slice(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function encodeCursor(cursor: Cursor): string {
  return btoa(JSON.stringify(cursor)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

// null for anything this connection didn't make: garbage, an edited cursor,
// or one from another company or person. All get the same answer.
function decodeCursor(text: string, tag: string): Cursor | null {
  try {
    const json = atob(text.replaceAll("-", "+").replaceAll("_", "/"));
    const parsed = cursorSchema.safeParse(JSON.parse(json));
    return parsed.success && parsed.data.t === tag ? parsed.data : null;
  } catch {
    return null;
  }
}

const orderSchema = z.object({
  order_id: z.string(),
  order_no: z.string(),
  order_date: z.string(),
  customer: z.string(),
  city: z.string(),
  products: z.number(),
  total: z.number(),
});
type Order = z.infer<typeof orderSchema>;

export function registerListOrders(server: McpServer, db: Db, ctx: TenantContext): void {
  // registerAppTool is registerTool plus the MCP Apps link: _meta.ui.resourceUri
  // names the widget a host shows with the result (the OrdersTable). A host
  // without MCP Apps ignores it and shows the text below, so nothing is lost.
  registerAppTool(
    server,
    "list_orders",
    {
      title: "List orders",
      description:
        // Written for the model: it reads this to choose between the table,
        // the chart (get_sales_summary) and the form (start_order), so each
        // description says when to use it and which tool to use instead.
        "Show the user's own company's individual orders as an ORDERS TABLE the user can page through. " +
        "Use it when the user wants to see, browse, find or check particular orders: 'show my recent orders', " +
        "'orders from Karachi Mart in November', 'did anyone order power banks last week?'. " +
        "Newest first, one page at a time, with each order's number, date, customer, city, number of products and " +
        "total in the company's currency, plus how many orders match and their total value. Optionally filter by a date range, a customer " +
        "(exact email or part of the name) and a product (part of its name). If next_cursor is not null, more orders " +
        "match: the user can page in the table, or call again with the same filters and that cursor. " +
        "The table shows every row, so reply with a short summary, not the rows. " +
        "Not for totals, trends or rankings (use get_sales_summary, which shows a chart), and not for recording an " +
        "order (use start_order).",
      inputSchema: z.object({
        from: isoDate("from").optional().describe("First order date to include, as YYYY-MM-DD."),
        to: isoDate("to").optional().describe("Last order date to include, as YYYY-MM-DD."),
        customer: z
          .string()
          .trim()
          .min(1, "Leave customer out, or give at least one character.")
          .max(200, "The customer can be at most 200 characters.")
          .optional()
          .describe("Only this customer's orders: their exact email, or part of their name."),
        product: z
          .string()
          .trim()
          .min(1, "Leave product out, or give at least one character.")
          .max(200, "The product can be at most 200 characters.")
          .optional()
          .describe("Only orders containing a product whose name contains this text."),
        limit: z
          .number()
          .int("The limit must be a whole number from 1 to 50.")
          .min(1, "The limit must be at least 1.")
          .max(50, "The limit can be at most 50.")
          .default(20)
          .describe("Most orders on this page, from 1 to 50. Defaults to 20."),
        cursor: z
          .string()
          .max(200, "That cursor isn't one this tool returned.")
          .optional()
          .describe("next_cursor from the previous page, unchanged. Leave out for the first page."),
      }),
      outputSchema: z.object({
        orders: z.array(orderSchema),
        matching_orders: z.number(),
        matching_total: z.number(),
        next_cursor: z.string().nullable(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      // The widget's own Next and Previous buttons call this same tool again
      // (through the host, as the same signed-in user), so it stays visible to
      // both the model and the widget.
      _meta: { ui: { resourceUri: WIDGET_URIS.ordersTable } },
    },
    async ({ from, to, customer, product, limit, cursor }) => {
      if (from && to && from > to) {
        return toolError(`The from date (${from}) is after the to date (${to}). Swap them and call again.`);
      }
      const tag = await connectionTag(ctx);
      const after = cursor === undefined ? null : decodeCursor(cursor, tag);
      if (cursor !== undefined && after === null) {
        return toolError("That cursor isn't one this tool returned. Call again without a cursor to start from the first page.");
      }

      const filters = [ctx.orgId, from ?? null, to ?? null, customer ?? null, customer ? likeSafe(customer) : null, product ? likeSafe(product) : null];
      let page: Order[];
      let totals: { orders: number; total: number };
      try {
        [page, totals] = await db(async (client) => {
          const rows = (await client.query<Order>(LIST_ORDERS_PAGE, [...filters, after?.d ?? null, after?.id ?? null, limit + 1])).rows;
          const sums = (await client.query<{ orders: number; total: number }>(LIST_ORDERS_TOTALS, filters)).rows[0]!;
          return [rows, sums] as const;
        });
      } catch (error) {
        return databaseError(ctx, "list_orders", error, "Try the same call again in a few seconds.");
      }

      const more = page.length > limit;
      const orders = page.slice(0, limit);
      const last = orders.at(-1);
      const next_cursor = more && last ? encodeCursor({ d: last.order_date, id: last.order_id, t: tag }) : null;

      const text =
        orders.length === 0
          ? cursor
            ? "No more orders match."
            : "No orders match for this company."
          : `${totals.orders} orders match (total ${totals.total} PKR). This page:\n${toTable(orders)}` +
            (next_cursor ? `\nMore orders match: call again with cursor "${next_cursor}".` : "");
      return {
        content: [{ type: "text", text }],
        structuredContent: { orders, matching_orders: totals.orders, matching_total: totals.total, next_cursor },
      };
    },
  );
}
