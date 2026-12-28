import { z } from "zod";
import type { Db } from "../db/client";
import { logToolFailure } from "../log";
import type { ReportParams } from "../reports/params";
import { endReport } from "../reports/reports";
import { runState } from "../reports/run-state";
import { ensureRun, type RecordedReport, recordReport } from "../reports/start";
import { END_REASONS } from "../reports/steps";
import { envelopeOf, type TenantContext } from "../tenant/context";
import { databaseError, toolError } from "./errors";

// What generate_sales_report (a task) and start_sales_report (its plain
// fallback) share, so that either one finds the work the other started.

export function yearInput() {
  // The server is built for each request, so this is always the current year.
  const thisYear = new Date().getUTCFullYear();
  return z
    .number()
    .int()
    .min(2000, "The year must be 2000 or later.")
    .max(thisYear, `The year can't be in the future: at most ${thisYear}.`)
    .describe("The calendar year to report on, such as 2026. The current year covers the orders so far.");
}

type Started = { ok: true; report: RecordedReport } | { ok: false; reply: ReturnType<typeof toolError> };

// First the row in Neon, then the Workflow run with the row's id. When this
// returns ok, both exist, or the report is a draft that already waits for
// approval and needs no work.
export async function startReport(
  tool: string,
  db: Db,
  workflow: Pick<Workflow<ReportParams>, "create" | "get">,
  ctx: TenantContext,
  year: number,
): Promise<Started> {
  const record = () => db((client) => recordReport(client, ctx.orgId, ctx.userId, year), { write: true });
  let report: RecordedReport;
  try {
    report = await record();
    // An earlier run that broke off stays ended, and this call makes a new
    // report. Starting the old one over would bring a task back to life after
    // tasks/get may have called it failed.
    if (!report.isNew && report.status === "running" && (await runState(workflow, report.id)) === "broken") {
      const { id } = report;
      await db((client) => endReport(client, ctx.orgId, id, "failed", END_REASONS.brokeOff), { write: true });
      report = await record();
    }
  } catch (error) {
    return { ok: false, reply: databaseError(ctx, tool, error, "Call it again with the same year in a few seconds: that never makes two unfinished reports.") };
  }
  if (report.status === "awaiting_approval") return { ok: true, report };

  try {
    // Also for a report that was already running: if an earlier call
    // stopped between the row and the run, this one finishes the job.
    // The company and user come from the verified token, and no role goes
    // along: the steps look up the current one.
    await ensureRun(workflow, report.id, { v: 1, tenant: envelopeOf(ctx), year });
  } catch (error) {
    logToolFailure(ctx, tool, error);
    return { ok: false, reply: toolError(`The report for ${year} is recorded, but its work couldn't be started. Call ${tool} again with the same year in a few seconds: that continues the same run.`) };
  }
  return { ok: true, report };
}

// The answer without a task: the run ID, and what to do with it.
export function startedInWords(report: RecordedReport, year: number): string {
  return report.status === "awaiting_approval"
    ? `The user already has a draft report for ${year}, run ${report.id}. It is waiting for an admin's approval and isn't published, so nothing new was started. See it with get_report_status; an admin can approve it with approve_report.`
    : `${report.isNew ? "Started" : "Already working on"} the sales report for ${year}, run ${report.id}. It isn't ready yet: it is being built in the background. ` +
        "Check it with get_report_status and this run ID in about 15 seconds.";
}
