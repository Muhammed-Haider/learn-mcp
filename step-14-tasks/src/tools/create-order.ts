import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "../tenant/context";
import type { Db } from "../db/client";
import { FixableError, recordOrder } from "../sales/record-order";
import { todayUtc } from "./dates";
import { databaseError, toolError } from "./errors";
import { orderCustomer, orderDate, orderItems, recordedOrder } from "./order-input";
import { toTable } from "./table";
import type { LimitWrite } from "./write-limit";

export { NO_SUCH_CUSTOMER, NO_SUCH_PRODUCT } from "../sales/record-order";

// Records a new order for the caller's company in ONE call. The checks and
// the transaction are in src/sales/record-order.ts, shared with submit_draft.
export function registerCreateOrder(server: McpServer, db: Db, ctx: TenantContext, limitWrite: LimitWrite): void {
  server.registerTool(
    "create_order",
    {
      title: "Create an order",
      description:
        "Record a new sales order for the user's own company: one existing customer and one to 20 different products " +
        "with quantities. Each line is priced at the product's current list price, and the order gets the next order " +
        "number (SO-....). The order date is today unless the user gives an earlier one. To take a new order, open " +
        "start_order's form instead, so the user checks and submits it. For an order built over several messages, use " +
        "add_to_draft. Call this directly only when the chat can't " +
        "show forms, or the user has given the exact customer, every product and quantity and confirmed them.",
      inputSchema: z.object({
        customer: orderCustomer,
        items: orderItems.describe("The products and quantities, each product once."),
        order_date: orderDate,
      }),
      outputSchema: z.object(recordedOrder),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ customer, items, order_date }) => {
      const refused = await limitWrite("create_order");
      if (refused) return refused;
      const date = order_date ?? todayUtc();
      try {
        const { order } = await db((client) => recordOrder(client, ctx.orgId, { customer, items, date }), { write: true });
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
