import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "../tenant/context";
import type { Db } from "../db/client";
import { START_ORDER_CUSTOMERS, START_ORDER_PRODUCTS } from "../sales/orders";
import { WIDGET_URIS } from "../widgets/resources";
import { databaseError } from "./errors";

// Opens the order form (step 09). It only READS: the company's products with
// today's prices and its recent customers, so the form has something to pick
// from. Nothing is written here. The order is recorded only when the user
// presses "Create order" in the form, which calls create_order through the
// host (widgets/src/order-form/OrderForm.tsx), so a write always needs the
// user's own click, and create_order's checks still decide what is allowed.
//
// Kept apart from create_order on purpose: opening a form must be safe for the
// model to do whenever the user wants to place an order, while create_order
// stays a write the model calls only after the user has confirmed.

const MAX_PRODUCTS = 50;
const MAX_CUSTOMERS = 20;

export function registerStartOrder(server: McpServer, db: Db, ctx: TenantContext): void {
  registerAppTool(
    server,
    "start_order",
    {
      title: "Open the order form",
      description:
        "Open an ORDER FORM for the user's own company, where the user picks the customer, products and quantities " +
        "and records the order themselves with its Create order button. Use it whenever the user wants to place, " +
        "enter, record or start a new order: 'I want to place an order', 'new order for Karachi Mart', " +
        "'order 10 USB-C cables for Lahore Traders'. Pass any customer, products and quantities they mentioned, to " +
        "fill the form in. Records nothing by itself: don't say an order was created until the form reports it. " +
        "Returns the company's products with list prices (in the company's own currency) and its most recent customers. " +
        "For an order the user builds bit by bit over several messages, use add_to_draft. " +
        "Not for looking at existing orders (use list_orders).",
      inputSchema: z.object({
        customer: z
          .string()
          .trim()
          .min(1, "Leave customer out, or give at least one character.")
          .max(200, "The customer can be at most 200 characters.")
          .optional()
          .describe("A customer the user mentioned, by name or email, to fill in."),
        items: z
          .array(
            z.object({
              product: z.string().trim().min(1).max(200).describe("A product name the user mentioned."),
              quantity: z.number().int().min(1).max(10_000).describe("How many, from 1 to 10,000."),
            }),
          )
          .max(20, "An order can have at most 20 products.")
          .optional()
          .describe("Products and quantities the user mentioned, to fill in."),
      }),
      outputSchema: z.object({
        products: z.array(z.object({ name: z.string(), list_price: z.number() })),
        customers: z.array(z.object({ name: z.string(), email: z.string(), city: z.string() })),
        products_truncated: z.boolean(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGET_URIS.orderForm } },
    },
    async () => {
      let products: { name: string; list_price: number }[];
      let customers: { name: string; email: string; city: string }[];
      try {
        // The company comes only from the token (ctx), never from the input.
        [products, customers] = await db(async (client) => [
          (await client.query<{ name: string; list_price: number }>(START_ORDER_PRODUCTS, [ctx.orgId, MAX_PRODUCTS + 1])).rows,
          (await client.query<{ name: string; email: string; city: string }>(START_ORDER_CUSTOMERS, [ctx.orgId, MAX_CUSTOMERS])).rows,
        ]);
      } catch (error) {
        return databaseError(ctx, "start_order", error, "Try the same call again in a few seconds.");
      }
      const products_truncated = products.length > MAX_PRODUCTS;
      products = products.slice(0, MAX_PRODUCTS);

      // Short on purpose: the widget shows the lists; the model only needs to
      // know the form is open and what it offers.
      const text =
        products.length === 0
          ? "This company has no products yet, so no order can be placed."
          : `Opened an order form with ${products.length} products${products_truncated ? " (the first 50)" : ""} and ` +
            `${customers.length} recent customers. Nothing is recorded until the user presses Create order. ` +
            "In a chat without forms, record the order with create_order once the user confirms the customer, products and quantities.";
      return { content: [{ type: "text", text }], structuredContent: { products, customers, products_truncated } };
    },
  );
}
