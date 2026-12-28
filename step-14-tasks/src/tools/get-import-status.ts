import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Db } from "../db/client";
import { FAILURE_GROUPS, type ImportProgress, readImportProgress, ROWS_PER_GROUP } from "../imports/imports";
import type { TenantContext } from "../tenant/context";
import { databaseError, toolError } from "./errors";

// get_import_status (step 12): how far a bulk import has got. The queue
// consumer works after bulk_import_orders has answered, and it has no way to
// tell the chat, so the model asks here.
//
// No admin check, on purpose. It shows a person only the imports they started
// themselves, and someone who was demoted halfway must be able to see that
// their import was stopped, and why.

const failureGroup = z.object({
  reason: z.string(),
  count: z.number(),
  rows: z.array(z.number()),
  // More rows failed for this reason than are listed.
  rows_shortened: z.boolean(),
});

const importStatus = z.object({
  import_id: z.string(),
  status: z.enum(["in_progress", "finished", "refused", "not_confirmed"]),
  finished: z.boolean(),
  rows_total: z.number(),
  rows_done: z.number(),
  rows_failed: z.number(),
  rows_waiting: z.number(),
  started_at: z.string(),
  refused_reason: z.string().optional(),
  failures: z.array(failureGroup),
  // More reasons exist than are listed.
  failures_shortened: z.boolean(),
});
type ImportStatusReply = z.infer<typeof importStatus>;

export function registerGetImportStatus(server: McpServer, db: Db, ctx: TenantContext): void {
  server.registerTool(
    "get_import_status",
    {
      title: "Check an order import",
      description:
        "Show how far a CSV import started with bulk_import_orders has got: how many orders are saved, failed and " +
        "waiting, whether it is finished, and why rows failed, grouped by reason. Use it when the user asks about an " +
        "import, or about 15 seconds after starting one; don't call it in a loop. It shows only imports the user " +
        "started themselves. Row numbers match the spreadsheet, where the header is row 1.",
      inputSchema: z.object({
        import_id: z
          .uuid("The import ID must be the one bulk_import_orders returned.")
          .optional()
          .describe("The import ID from bulk_import_orders. Leave out for the user's most recent import."),
      }),
      outputSchema: importStatus,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ import_id }) => {
      let progress;
      try {
        progress = await db((client) => readImportProgress(client, ctx.orgId, ctx.userId, import_id ?? null));
      } catch (error) {
        return databaseError(ctx, "get_import_status", error, "The import itself isn't affected. Try the same call again in a few seconds.");
      }
      if (!progress) {
        return toolError(
          import_id
            // The same words for a made-up ID, a colleague's and another company's.
            ? "This user has started no import with that ID in this company. Check the ID, or leave it out for their most recent import."
            : "This user hasn't imported any orders in this company yet.",
        );
      }
      const reply = toReply(progress);
      return { content: [{ type: "text", text: describe(reply, progress.overdue) }], structuredContent: reply };
    },
  );
}

function toReply(p: ImportProgress): ImportStatusReply {
  const waiting = Math.max(0, p.total_rows - p.saved - p.failed);
  // Refused comes first: its waiting rows will never be handled. "sending"
  // with no row handled means we never saw the queue accept the messages.
  const status =
    p.status === "refused" ? "refused"
    : waiting === 0 ? "finished"
    : p.status === "sending" && p.saved + p.failed === 0 ? "not_confirmed"
    : "in_progress";
  return {
    import_id: p.import_id,
    status,
    finished: status === "finished" || status === "refused",
    rows_total: p.total_rows,
    rows_done: p.saved,
    rows_failed: p.failed,
    rows_waiting: waiting,
    started_at: p.started_at,
    ...(p.refused_reason !== null && { refused_reason: p.refused_reason }),
    failures: p.failures.map((f) => ({ ...f, rows_shortened: f.count > f.rows.length })),
    failures_shortened: p.reasons > p.failures.length,
  };
}

// The numbers in words, then what to do next. Every reason is one of our own
// fixed sentences (src/imports/check-rows.ts), never text from the CSV.
function describe(s: ImportStatusReply, overdue: boolean): string {
  const counts = `${s.rows_done} of ${s.rows_total} orders saved, ${s.rows_failed} failed, ${s.rows_waiting} not handled`;
  const next = {
    finished: `Import finished: ${counts}.`,
    refused: `Import stopped: ${counts}. ${s.refused_reason ?? ""} The orders already saved stay, and the rest won't be imported.`,
    not_confirmed:
      `It isn't certain that this import's rows reached the queue: ${counts}. ` +
      "Call bulk_import_orders again with the same CSV: that continues this import and imports nothing twice.",
    in_progress: overdue
      ? `Import stuck for more than a day: ${counts}. The waiting rows have probably expired. ` +
        "Call bulk_import_orders again with the same CSV: that continues this import and imports nothing twice."
      : `Import still running: ${counts} yet. Check again in about 15 seconds, or when the user asks; don't call this in a loop.`,
  }[s.status];
  if (s.failures.length === 0) return next;

  const lines = s.failures.map((f) => `- ${f.count} failed: ${f.reason} Rows ${f.rows.join(", ")}${f.rows_shortened ? ", and more" : ""}.`);
  return [
    next,
    `Why rows failed (the header is row 1)${s.failures_shortened ? `, the ${FAILURE_GROUPS} most common reasons` : ""}:`,
    ...lines,
    "To import the failed rows, fix them and send ONLY those rows, with the header, as a new CSV. Don't send the whole corrected file: its good rows would be imported a second time.",
    ...(s.failures.some((f) => f.rows_shortened) ? [`At most ${ROWS_PER_GROUP} row numbers are listed for each reason; the user can find the others by checking the CSV for the same problem.`] : []),
  ].join("\n");
}
