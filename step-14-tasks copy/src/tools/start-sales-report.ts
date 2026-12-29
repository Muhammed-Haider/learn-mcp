import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Db } from "../db/client";
import type { ReportParams } from "../reports/params";
import { calendarYear } from "../reports/period";
import type { TenantContext } from "../tenant/context";
import { startedInWords, startReport } from "./start-report";
import type { LimitWrite } from "./write-limit";

// start_sales_report (step 13): records a report, starts its Workflow run and
// answers at once. The run does the work afterwards, so a big year can't
// outlast a tool call. Any member may start one: it only reads sales the
// member can already ask about, and an admin decides about publishing.
// Since step 14 it is the plain way in, beside generate_sales_report.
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
      title: "Start a yearly sales report (plain)",
      description:
        "The plain fallback for generate_sales_report: use that one first, and this one only if it isn't available or " +
        "didn't work. It starts the same full sales report for one calendar year of the user's own company, saved as a " +
        "draft that an admin must approve with approve_report before it is published. Use it only when the user asks for " +
        "a yearly REPORT to be made. It returns a run ID right away and works in the background, so don't tell the user " +
        "the report is ready: check with get_report_status. While the user has an unfinished report for that year, " +
        "calling it again returns the same run ID and starts nothing new. Once that report has ended, it starts another one.",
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

      const started = await startReport("start_sales_report", db, workflow, ctx, calendarYear(year));
      if (!started.ok) return started.reply;
      const { report } = started;
      return {
        content: [{ type: "text", text: startedInWords(report, calendarYear(year)) }],
        structuredContent: {
          run_id: report.id,
          year,
          status: report.status === "awaiting_approval" ? ("awaiting_approval" as const) : ("running" as const),
          already_started: !report.isNew,
        },
      };
    },
  );
}
