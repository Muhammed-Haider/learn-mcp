import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Db } from "../db/client";
import { logToolFailure } from "../log";
import { FIND_PRODUCTS } from "../sales/orders";
import { findCustomer, findProducts, FixableError, recordOrder, roundMoney } from "../sales/record-order";
import { type Draft, MAX_DRAFT_ITEMS, type UserState } from "../state/user-state";
import type { TenantContext } from "../tenant/context";
import { todayUtc } from "./dates";
import { databaseError, toolError } from "./errors";
import { orderCustomer, orderDate, orderItems, recordedOrder } from "./order-input";
import { toTable } from "./table";
import type { LimitWrite } from "./write-limit";

// An order built over several messages. The draft lives in the signed-in
// user's own Durable Object (src/state/), so it survives between calls, chats
// and apps, while this server still keeps nothing in memory. Neon stays the
// source of truth: names are checked there, prices are read there, and only
// submit_draft writes an order.
//
// No tool here takes a user, company or draft id. `state` opens the caller's
// own object and can open no other.

const STILL_SUBMITTING =
  "This draft is being submitted, and it isn't known yet whether its order was saved, so it can't be changed. " +
  "Call submit_draft again to finish it: that never records the order twice.";
const NO_DRAFT = "There is no draft order. Start one with add_to_draft.";

const CANT_SUBMIT = {
  empty: `${NO_DRAFT} If you just submitted one, its order may already be recorded: check with list_orders.`,
  no_items: "The draft has no products yet. Add some with add_to_draft.",
  no_customer: "The draft has no customer yet. Set one with add_to_draft.",
};

const draftItems = z.array(z.object({ product: z.string(), quantity: z.number() }));

export function registerDraftTools(
  server: McpServer,
  db: Db,
  state: () => DurableObjectStub<UserState>,
  ctx: TenantContext,
  limitWrite: LimitWrite,
): void {
  // When the Durable Object itself can't be reached.
  const draftStoreError = (tool: string, error: unknown, whatToDo: string) => {
    logToolFailure(ctx, tool, error);
    return toolError(`The draft store didn't respond, so ${tool} couldn't finish. ${whatToDo}`);
  };

  server.registerTool(
    "add_to_draft",
    {
      title: "Add to the draft order",
      description:
        "Add products, or set the customer, on the user's own DRAFT ORDER, which is kept between messages and chats. " +
        "Use it when the user builds an order bit by bit: 'start an order for Ayesha Traders', 'add 5 power banks', " +
        "'make that 8'. Starts a draft if there is none. A product already in the draft gets the NEW quantity, not the " +
        "sum: for '2 more', send the total. Records no order: that is submit_draft. To take a product out, clear the " +
        "draft and add the rest again. A draft left unchanged for 24 hours is cleared automatically.",
      inputSchema: z
        .object({
          customer: orderCustomer.optional(),
          items: orderItems.optional().describe("Products and their total quantities in the draft, each product once."),
        })
        .refine((input) => input.customer !== undefined || input.items !== undefined, "Give a customer, products, or both."),
      outputSchema: z.object({ customer: z.string().nullable(), items: draftItems }),
      // Not destructive: it only edits an unsubmitted draft. Idempotent,
      // because quantities are replaced, so a repeat changes nothing.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ customer, items = [] }) => {
      const refused = await limitWrite("add_to_draft");
      if (refused) return refused;
      // Check the names now, so a mistake shows up while the user is still
      // talking about it, and keep the catalogue's own spelling.
      let change: Parameters<UserState["updateDraft"]>[0];
      try {
        change = await db(async (client) => {
          const buyer = customer === undefined ? undefined : await findCustomer(client, ctx.orgId, customer);
          const products = items.length > 0 ? await findProducts(client, ctx.orgId, items.map((i) => i.product)) : new Map();
          return {
            ...(buyer && { customer: { name: buyer.name, email: buyer.email } }),
            items: items.map((i) => ({ product: products.get(i.product.toLowerCase())!.name as string, quantity: i.quantity })),
          };
        });
      } catch (error) {
        if (error instanceof FixableError) return toolError(`${error.message} The draft wasn't changed.`);
        return databaseError(ctx, "add_to_draft", error, "The draft wasn't changed. Try the same call again in a few seconds.");
      }

      try {
        const result = await state().updateDraft(change);
        if (result.status !== "saved") {
          return toolError(
            result.status === "submitting"
              ? STILL_SUBMITTING
              : `A draft can hold at most ${MAX_DRAFT_ITEMS} different products. The draft wasn't changed.`,
          );
        }
        const { draft } = result;
        return {
          content: [
            {
              type: "text",
              text:
                `Draft for ${draft.customer?.name ?? "(no customer yet)"}, ${draft.items.length} product(s). Not recorded as an order yet.` +
                (draft.items.length > 0 ? `\n${toTable(draft.items)}` : ""),
            },
          ],
          structuredContent: { customer: draft.customer?.name ?? null, items: draft.items },
        };
      } catch (error) {
        return draftStoreError("add_to_draft", error, "Try the same call again: it can't add anything twice.");
      }
    },
  );

  server.registerTool(
    "view_draft",
    {
      title: "View the draft order",
      description:
        "Show the user's own draft order: its customer, products, quantities, today's list prices and the estimated " +
        "total, and what is still missing before it can be submitted. Use it when the user asks what is in the order " +
        "so far, and always before submit_draft. For orders already recorded, use list_orders. Takes no input.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        empty: z.boolean(),
        customer: z.string().nullable(),
        lines: z.array(z.object({ product: z.string(), quantity: z.number(), unit_price: z.number().nullable(), amount: z.number().nullable() })),
        estimated_total: z.number(),
        still_needed: z.array(z.string()),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      let draft: Draft | null;
      try {
        draft = await state().getDraft();
      } catch (error) {
        return draftStoreError("view_draft", error, "Try the same call again in a few seconds.");
      }
      if (!draft) {
        return {
          content: [{ type: "text", text: NO_DRAFT }],
          structuredContent: { empty: true, customer: null, lines: [], estimated_total: 0, still_needed: ["a customer", "at least one product"] },
        };
      }

      const names = draft.items.map((i) => i.product.toLowerCase());
      let prices = new Map<string, number>();
      if (names.length > 0) {
        try {
          const rows = await db(async (client) => (await client.query<{ name: string; list_price: string }>(FIND_PRODUCTS, [ctx.orgId, names])).rows);
          prices = new Map(rows.map((p) => [p.name.toLowerCase(), Number(p.list_price)]));
        } catch (error) {
          return databaseError(ctx, "view_draft", error, "The draft is safe. Try the same call again in a few seconds.");
        }
      }
      // null: the product has left the catalogue since it was added.
      const lines = draft.items.map((i) => {
        const price = prices.get(i.product.toLowerCase()) ?? null;
        return { ...i, unit_price: price, amount: price === null ? null : roundMoney(price * i.quantity) };
      });
      const still_needed = [
        ...(draft.customer ? [] : ["a customer"]),
        ...(lines.length > 0 ? [] : ["at least one product"]),
        ...lines.filter((l) => l.unit_price === null).map((l) => `a replacement for ${l.product}, which is no longer in the catalogue`),
      ];
      const estimated_total = roundMoney(lines.reduce((sum, l) => sum + (l.amount ?? 0), 0));
      const text = [
        `Draft for ${draft.customer?.name ?? "(no customer yet)"}, estimated total ${estimated_total} at today's list prices.`,
        ...(lines.length > 0 ? [toTable(lines)] : []),
        draft.submitting
          ? STILL_SUBMITTING
          : still_needed.length > 0
            ? `Still needed: ${still_needed.join("; ")}.`
            : "Ready to submit once the user confirms it.",
      ].join("\n");
      return {
        content: [{ type: "text", text }],
        structuredContent: { empty: false, customer: draft.customer?.name ?? null, lines, estimated_total, still_needed },
      };
    },
  );

  server.registerTool(
    "clear_draft",
    {
      title: "Clear the draft order",
      description:
        "Throw away the user's own draft order: its customer and every product in it. It can't be brought back. Use it " +
        "only when the user asks to cancel or restart the draft. Orders already recorded aren't touched. Takes no input.",
      inputSchema: z.object({}),
      outputSchema: z.object({ cleared: z.boolean() }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      const refused = await limitWrite("clear_draft");
      if (refused) return refused;
      try {
        const result = await state().clearDraft();
        if (result === "submitting") return toolError(STILL_SUBMITTING);
        const cleared = result === "cleared";
        return {
          content: [{ type: "text", text: cleared ? "The draft was cleared." : "There was no draft to clear." }],
          structuredContent: { cleared },
        };
      } catch (error) {
        return draftStoreError("clear_draft", error, "Try the same call again in a few seconds.");
      }
    },
  );

  server.registerTool(
    "submit_draft",
    {
      title: "Submit the draft order",
      description:
        "Record the user's own draft as a real sales order, at today's list prices, and clear the draft. Call it only " +
        "after showing the draft with view_draft and getting the user's clear yes to it. If it fails or no answer " +
        "comes back, call it again: the same draft is never recorded twice.",
      inputSchema: z.object({ order_date: orderDate }),
      outputSchema: z.object({ ...recordedOrder, already_recorded: z.boolean() }),
      // Not destructive: the draft's contents move into the order. Idempotent,
      // because one draft can only ever become one order.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ order_date }) => {
      const refused = await limitWrite("submit_draft");
      if (refused) return refused;
      let draft: Draft;
      try {
        const begun = await state().beginSubmit();
        if (begun.status !== "ready") return toolError(CANT_SUBMIT[begun.status]);
        draft = begun.draft;
      } catch (error) {
        return draftStoreError("submit_draft", error, "No order was created by this call. Call submit_draft again in a few seconds.");
      }

      let recorded: Awaited<ReturnType<typeof recordOrder>>;
      try {
        recorded = await db(
          (client) =>
            recordOrder(client, ctx.orgId, {
              customer: draft.customer!.email, // beginSubmit checked it; the email is unique, a name may not be
              items: draft.items,
              date: order_date ?? todayUtc(),
              draftId: draft.id,
            }),
          { write: true },
        );
      } catch (error) {
        if (error instanceof FixableError) {
          // Certain that nothing was saved, so let the user edit the draft. If
          // this fails, the draft only stays frozen until the next submit.
          await state().releaseSubmit(draft.id).catch((e) => logToolFailure(ctx, "submit_draft", e));
          return toolError(`${error.message} No order was created, and the draft was kept so you can fix it.`);
        }
        // The connection may have dropped after the order was saved, so the
        // draft stays frozen: the next submit finds out what happened.
        return databaseError(
          ctx,
          "submit_draft",
          error,
          "The draft is safe. Call submit_draft again in a few seconds: if the order was already saved, you get that same order back.",
        );
      }

      // Only now, with the order saved. If this fails the order still stands,
      // so say so; the leftover draft can't become a second order.
      let leftover = "";
      try {
        await state().finishSubmit(draft.id);
      } catch (error) {
        logToolFailure(ctx, "submit_draft", error);
        leftover = "\nThe draft couldn't be cleared yet. Call submit_draft again to clear it: no second order is made.";
      }
      const { order, alreadyRecorded } = recorded;
      return {
        content: [
          {
            type: "text",
            text:
              `${alreadyRecorded ? "This draft was already recorded as" : "Created"} order ${order.order_no} for ${order.customer} ` +
              `on ${order.order_date}, total ${order.total}:\n${toTable(order.lines)}${leftover}`,
          },
        ],
        structuredContent: { ...order, already_recorded: alreadyRecorded },
      };
    },
  );
}
