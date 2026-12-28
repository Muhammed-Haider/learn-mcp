import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Db } from "../db/client";
import { logToolFailure } from "../log";
import type { ReportParams } from "../reports/params";
import { ensureRun, recordReport } from "../reports/start";
import { envelopeOf, type TenantContext } from "../tenant/context";
import { databaseError, toolError } from "./errors";
import type { LimitWrite } from "./write-limit";

// start_sales_report (step 13): records a report, starts its Workflow run and
// answers at once. The run does the work afterwards, so a big year can't
// outlast a tool call. Any member may start one: it only reads sales the
// member can already ask about, and an admin decides about publishing.
export function registerStartSalesReport(
  server: McpServer,
  db: Db,
  workflow: Pick<Workflow<ReportParams>, "create" | "get">,
  ctx: TenantContext,
  limitWrite: LimitWrite,
): void {
  // The server is built for each request, so this is always the current year.
  const thisYear = new Date().getUTCFullYear();
  server.registerTool(
    "start_sales_report",
    {
      title: "Start a yearly sales report",
      description:
        "Start building a full sales report for one calendar year of the user's own company: totals by month, product " +
        "and customer, saved as a draft that an admin must approve with approve_report before it is published. Use it only when the user asks for a yearly REPORT " +
        "to be made; for a quick figure use answer_business_question, and for a chart get_sales_summary. It returns a " +
        "run ID right away and works in the background, so don't tell the user the report is ready: check with " +
        "get_report_status. While the user has an unfinished report for that year, calling it again returns the same " +
        "run ID and starts nothing new. Once that report has ended, it starts another one.",
      inputSchema: z.object({
        year: z
          .number()
          .int()
          .min(2000, "The year must be 2000 or later.")
          .max(thisYear, `The year can't be in the future: at most ${thisYear}.`)
          .describe("The calendar year to report on, such as 2026. The current year covers the orders so far."),
      }),
      outputSchema: z.object({
        run_id: z.string(),
        year: z.number(),
        status: z.enum(["running", "awaiting_approval"]),
        already_started: z.boolean(),
      }),
      // Adds a report, never changes or removes one (not destructive). NOT
      // idempotent: a repeat during a run changes nothing, but once the report
      // has ended the same call makes a second one. Clients may repeat an
      // idempotent tool by themselves, so the hint must hold every time.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ year }) => {
      const refused = await limitWrite("start_sales_report");
      if (refused) return refused;

      let report;
      try {
        report = await db((client) => recordReport(client, ctx.orgId, ctx.userId, year), { write: true });
      } catch (error) {
        return databaseError(ctx, "start_sales_report", error, "Call it again with the same year in a few seconds: that never makes two unfinished reports.");
      }
      const reply = (text: string) => ({
        content: [{ type: "text" as const, text }],
        structuredContent: {
          run_id: report.id,
          year,
          status: report.status === "awaiting_approval" ? ("awaiting_approval" as const) : ("running" as const),
          already_started: !report.isNew,
        },
      });
      if (report.status === "awaiting_approval") {
        return reply(`The user already has a draft report for ${year}, run ${report.id}. It is waiting for an admin's approval and isn't published, so nothing new was started. See it with get_report_status; an admin can approve it with approve_report.`);
      }

      try {
        // Also for a report that was already running: if an earlier call
        // stopped between the row and the run, this one finishes the job.
        // The company and user come from the verified token, and no role goes
        // along: the steps look up the current one.
        await ensureRun(workflow, report.id, { v: 1, tenant: envelopeOf(ctx), year });
      } catch (error) {
        logToolFailure(ctx, "start_sales_report", error);
        return toolError(`The report for ${year} is recorded, but its work couldn't be started. Call start_sales_report again with the same year in a few seconds: that continues the same run.`);
      }
      return reply(
        `${report.isNew ? "Started" : "Already working on"} the sales report for ${year}, run ${report.id}. It isn't ready yet: it is being built in the background. ` +
          "Check it with get_report_status and this run ID in about 15 seconds.",
      );
    },
  );
}
