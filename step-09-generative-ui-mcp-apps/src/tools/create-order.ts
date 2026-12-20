import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "../tenant/context";
import type { Db } from "../db/client";
import {
  FIND_CUSTOMER,
  FIND_PRODUCTS,
  INSERT_ORDER,
  INSERT_ORDER_ITEMS,
  LOCK_ORDER_NUMBERS,
  NEXT_ORDER_NO,
} from "../sales/orders";
import { isoDate, todayUtc } from "./dates";
import { databaseError, toolError } from "./errors";
import { toTable } from "./table";

// Records a new order for the caller's company: the order and all its lines
// in ONE transaction, so it either fully exists or not at all. Prices come
// from the database (today's list price), never from the model.

// Something the model can fix: thrown inside the transaction, which rolls
// back, and turned into a tool error the model can act on.
class FixableError extends Error {}

// The same words whether the customer doesn't exist or belongs to another
// company, so a caller can't learn what other companies have (book lesson
// 19.10). The text never repeats what the model sent, for the same reason.
export const NO_SUCH_CUSTOMER =
  "No customer with that name or email in your company. Check the spelling, or find customers with answer_business_question (best_customers).";
export const NO_SUCH_PRODUCT =
  "Some of those products aren't in your company's catalogue. Use the exact product names, for example from get_sales_summary grouped by product.";

const itemSchema = z.object({
  product: z
    .string()
    .trim()
    .min(1, "Each line needs a product name.")
    .max(200, "A product name can be at most 200 characters.")
    .describe("The product's exact name, as in the catalogue."),
  quantity: z
    .number()
    .int("The quantity must be a whole number.")
    .min(1, "The quantity must be at least 1.")
    .max(10_000, "The quantity can be at most 10,000.")
    .describe("How many, from 1 to 10,000."),
});

export function registerCreateOrder(server: McpServer, db: Db, ctx: TenantContext): void {
  server.registerTool(
    "create_order",
    {
      title: "Create an order",
      description:
        "Record a new sales order for the user's own company: one existing customer and one to 20 different products " +
        "with quantities. Each line is priced at the product's current list price, and the order gets the next order " +
        "number (SO-....). The order date is today unless the user gives an earlier one. To take a new order, open " +
        "start_order's form instead, so the user checks and submits it. Call this directly only when the chat can't " +
        "show forms, or the user has given the exact customer, every product and quantity and confirmed them.",
      inputSchema: z.object({
        customer: z
          .string()
          .trim()
          .min(1, "Give the customer's exact name or email.")
          .max(200, "The customer can be at most 200 characters.")
          .describe("The customer's exact name or email."),
        items: z
          .array(itemSchema)
          .min(1, "An order needs at least one product.")
          .max(20, "An order can have at most 20 products.")
          .refine(
            (items) => new Set(items.map((i) => i.product.toLowerCase())).size === items.length,
            "Each product may appear once: add the quantities of repeated products together.",
          )
          .describe("The products and quantities, each product once."),
        order_date: isoDate("order")
          .refine((d) => d <= todayUtc(), "The order date can't be in the future.")
          .optional()
          .describe("The order date as YYYY-MM-DD, today or earlier. Leave out for today."),
      }),
      outputSchema: z.object({
        order_id: z.string(),
        order_no: z.string(),
        order_date: z.string(),
        customer: z.string(),
        lines: z.array(z.object({ product: z.string(), quantity: z.number(), unit_price: z.number(), amount: z.number() })),
        total: z.number(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ customer, items, order_date }) => {
      const date = order_date ?? todayUtc();
      try {
        const order = await db(
          async (client) => {
            const customers = (await client.query<{ customer_id: string; name: string }>(FIND_CUSTOMER, [ctx.orgId, customer])).rows;
            if (customers.length === 0) throw new FixableError(NO_SUCH_CUSTOMER);
            if (customers.length > 1) {
              throw new FixableError("More than one customer has that name. Give the customer's email instead.");
            }
            const buyer = customers[0]!;

            const wanted = items.map((i) => i.product.toLowerCase());
            const products = (await client.query<{ product_id: string; name: string }>(FIND_PRODUCTS, [ctx.orgId, wanted])).rows;
            if (products.length !== items.length) throw new FixableError(NO_SUCH_PRODUCT);
            const byName = new Map(products.map((p) => [p.name.toLowerCase(), p]));

            await client.query(LOCK_ORDER_NUMBERS, [ctx.orgId]);
            const orderNo = (await client.query<{ order_no: string }>(NEXT_ORDER_NO, [ctx.orgId])).rows[0]!.order_no;
            const orderId = (await client.query<{ order_id: string }>(INSERT_ORDER, [ctx.orgId, orderNo, buyer.customer_id, date])).rows[0]!.order_id;

            const ids = items.map((i) => byName.get(i.product.toLowerCase())!.product_id);
            const inserted = (
              await client.query<{ product_id: string; quantity: number; unit_price: number }>(INSERT_ORDER_ITEMS, [
                ctx.orgId,
                orderId,
                ids,
                items.map((i) => i.quantity),
              ])
            ).rows;
            const nameOf = new Map(products.map((p) => [p.product_id, p.name]));
            const lines = inserted.map((l) => ({
              product: nameOf.get(l.product_id)!,
              quantity: l.quantity,
              unit_price: l.unit_price,
              amount: Math.round(l.quantity * l.unit_price * 100) / 100,
            }));
            const total = Math.round(lines.reduce((sum, l) => sum + l.amount, 0) * 100) / 100;
            return { order_id: orderId, order_no: orderNo, order_date: date, customer: buyer.name, lines, total };
          },
          { write: true },
        );

        return {
          content: [
            {
              type: "text",
              text: `Created order ${order.order_no} for ${order.customer} on ${order.order_date}, total ${order.total} PKR:\n${toTable(order.lines)}`,
            },
          ],
          structuredContent: order,
        };
      } catch (error) {
        if (error instanceof FixableError) return toolError(error.message);
        return databaseError(ctx, "create_order", error, "No order was created. Try the same call again in a few seconds.");
      }
    },
  );
}
