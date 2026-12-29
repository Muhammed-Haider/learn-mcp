import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Db } from "../db/client";
import { MAX_CSV_BYTES, MAX_ROWS, parseOrderCsv } from "../imports/csv";
import { hashRows, markQueued, recordImport } from "../imports/imports";
import { COLUMNS, type OrderImportMessage, toMessages } from "../imports/message";
import { logToolFailure } from "../log";
import { envelopeOf, type TenantContext } from "../tenant/context";
import { databaseError, toolError } from "./errors";
import type { LimitWrite } from "./write-limit";

// bulk_import_orders (step 12): checks a CSV, records the import, puts its
// rows on the queue and answers at once. It saves no order itself: the queue
// consumer does that afterwards, so a big file can't outlast a tool call.
export function registerBulkImportOrders(
  server: McpServer,
  db: Db,
  queue: Pick<Queue<OrderImportMessage>, "sendBatch">,
  ctx: TenantContext,
  limitWrite: LimitWrite,
): void {
  server.registerTool(
    "bulk_import_orders",
    {
      title: "Import orders from a CSV",
      description:
        "Import many past or current sales orders into the user's own company from CSV text. The first line is the " +
        `header, with exactly these columns in any order: ${COLUMNS.join(",")}. Each line after it is one order for one ` +
        "product: the date as YYYY-MM-DD, today or earlier; the customer's exact name or email; the product's exact " +
        "name; a whole number; and the price paid for one unit (not the catalogue's), in the company's currency. " +
        `At most ${MAX_ROWS} orders. Pass on the user's CSV as it is: never invent, correct or ` +
        "leave out rows. It returns an import ID right away and the orders are saved in the background, so don't tell " +
        "the user they are saved: check with get_import_status. Bad rows are skipped and don't stop the others. Calling it again with the same CSV is " +
        "safe: it imports nothing twice. Admins only: don't retry a 403 'forbidden' error. " +
        "For a single order, use start_order or create_order.",
      inputSchema: z.object({
        csv: z
          .string()
          .min(1, "Give the CSV text.")
          // Characters here, bytes in parseOrderCsv: this one stops a huge text early.
          .max(MAX_CSV_BYTES, `The CSV can be at most ${MAX_CSV_BYTES} characters. Split it into smaller files, each with the header.`)
          .describe(`The CSV text, starting with its header line: ${COLUMNS.join(",")}.`),
      }),
      outputSchema: z.object({
        import_id: z.string(),
        rows_queued: z.number(),
        messages: z.number(),
        already_started: z.boolean(),
      }),
      // Adds orders, never changes or removes one (not destructive). The same
      // CSV twice is one import (idempotent). Touches only this server's data.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ csv }) => {
      const refused = await limitWrite("bulk_import_orders");
      if (refused) return refused;
      // One call can add hundreds of orders at prices the file sets, so it is
      // for admins only. The role was read from the membership table on this
      // request, so a demoted admin is refused on their very next call.
      if (ctx.role !== "admin") {
        return toolError(
          "Forbidden (403): bulk_import_orders is only for company admins, and this user is a member. " +
            "Nothing was imported. Don't retry; tell the user to ask one of their company's admins.",
        );
      }
      const parsed = parseOrderCsv(csv);
      if (!parsed.ok) return toolError(`${parsed.problem} Nothing was imported.`);

      const fileHash = await hashRows(parsed.rows);
      let recorded;
      try {
        recorded = await db((client) => recordImport(client, ctx.orgId, { userId: ctx.userId, fileHash, totalRows: parsed.rows.length }), {
          write: true,
        });
      } catch (error) {
        return databaseError(ctx, "bulk_import_orders", error, "Call it again with the same CSV in a few seconds: that imports nothing twice.");
      }
      const { record, isNew } = recorded;
      // The messages carry the person who started the import, so another admin
      // can't finish or repeat it.
      if (record.started_by !== ctx.userId) {
        return toolError(
          "Another admin of this company has already imported this same CSV, so nothing new was started. " +
            "To import more orders, send a CSV with only the new rows.",
        );
      }

      const messages = toMessages(envelopeOf(ctx), record.import_id, parsed.rows);
      const reply = (text: string) => ({
        content: [{ type: "text" as const, text }],
        structuredContent: {
          import_id: record.import_id, rows_queued: record.total_rows, messages: messages.length, already_started: !isNew,
        },
      });
      // Already on the queue. Unless it is unfinished after a day: then its
      // messages have expired, and they are sent again below, under the same id.
      if (record.status === "queued" && !record.overdue) {
        return reply(`This CSV was already started as import ${record.import_id}, so nothing new was queued. See how it went with get_import_status. To import more orders, send a CSV with only the new rows.`);
      }

      try {
        // At most 10 messages, so one sendBatch takes them all. If this import
        // was left at "sending" by an earlier call, they may go out a second
        // time. That is safe: the import id and row numbers are the same, so
        // the consumer recognises a row it has already done.
        await queue.sendBatch(messages.map((body) => ({ body })));
      } catch (error) {
        logToolFailure(ctx, "bulk_import_orders", error);
        return toolError(
          "The rows couldn't be put on the queue. Call bulk_import_orders again with the same CSV in a few seconds: " +
            "that continues this import and imports nothing twice.",
        );
      }
      try {
        await db((client) => markQueued(client, ctx.orgId, record.import_id), { write: true });
      } catch (error) {
        // The rows are on the queue, so the import runs whatever this row
        // says; the worst case is that a repeated call sends them once more.
        logToolFailure(ctx, "bulk_import_orders", error);
      }
      return reply(
        `${isNew ? "Started" : "Continued"} import ${record.import_id}: ${record.total_rows} orders are queued. They are being saved in the background, and the import isn't finished yet. ` +
          "Check it with get_import_status and this import ID in about 15 seconds.",
      );
    },
  );
}
