import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { z } from "zod";
import { type Approval, APPROVAL_EVENT, APPROVAL_TIMEOUT, approval, isTimeout } from "./approval";
import { ANSWER_EVENT, ANSWER_TIMEOUT } from "./confirmation";
import { periodOf, type ReportParams, reportParams, type ReportRun } from "./params";
import { checkStart, expireReport, loadPage, publishReport, readAnswer, recordFailure, saveReport } from "./steps";
import { combinePages, type PageTotals } from "./totals";

// generate_sales_report (step 13): a year of a company's sales, or since step
// 14 any run of months, built as saved steps and published once an admin
// approves it. Over a year, it first waits for the user to confirm.
//
// HOW IT SURVIVES A CRASH. Cloudflare saves what each step returns. After a
// crash, a deploy or a wait, run() starts again from the top, but a finished
// step isn't run again: step.do hands back its saved result. So:
// - everything that touches the outside world is inside a step;
// - outside the steps there is only code that does the same every time, fed by
//   the params and by step results. No clock, no random values;
// - a step's name is how its result is found again, so names are fixed.

// Neon or D1 being down, a dropped connection or a timeout usually passes.
// 10, 20, 40, 80 and 160 seconds ride out about five minutes of it. The timeout
// is per try: connecting is slow at times, and each statement is stopped after
// 5 seconds anyway.
const DATABASE_STEP = { retries: { limit: 5, delay: "10 seconds", backoff: "exponential" }, timeout: "2 minutes" } as const;

// If the database is why the run failed, writing that down fails too. So this
// is far more patient: 1 minute, doubling, 8 times is about 4 hours.
const LAST_WORD = { retries: { limit: 8, delay: "1 minute", backoff: "exponential" }, timeout: "2 minutes" } as const;

export class GenerateSalesReport extends WorkflowEntrypoint<Env, ReportParams> {
  async run(event: Readonly<WorkflowEvent<ReportParams>>, step: WorkflowStep): Promise<{ status: string }> {
    // Wrong params stay wrong, so no retry. Nothing is recorded either: they
    // are what says which company's report this would be.
    const params = reportParams.safeParse(event.payload);
    if (!params.success || !z.uuid().safeParse(event.instanceId).success) {
      throw new NonRetryableError("The report's params or id have the wrong shape");
    }
    const run: ReportRun = { ...params.data, reportId: event.instanceId };

    try {
      const status = await this.makeDraft(run, step);
      return status === "awaiting_approval" ? await this.waitAndPublish(run, step) : { status };
    } catch (error) {
      await step.do("record-failure", LAST_WORD, () => recordFailure(this.env, run));
      // Still an error to Cloudflare, so the run shows as errored there too.
      throw error;
    }
  }

  // Returns the status the report was left in.
  private async makeDraft(run: ReportRun, step: WorkflowStep): Promise<string> {
    const start = await step.do("check-start", DATABASE_STEP, () => checkStart(this.env, run));
    // Also "awaiting_approval": a run that was started over after its draft was
    // saved doesn't build the draft again, but goes on to wait for approval.
    if (start.stopped !== null) return start.stopped;
    if (start.confirm === "wait" || start.confirm === "answered") {
      const stopped = await this.waitForAnswer(run, step, start.confirm);
      if (stopped !== null) return stopped;
    }

    // After a restart this loop runs again from page 1, but each finished page
    // comes back from storage, so it soon reaches the page it was on.
    const pages: PageTotals[] = [];
    let after = "0";
    for (let page = 1, more = true; more; page++) {
      const from = after;
      const loaded = await step.do(`load-page-${page}`, DATABASE_STEP, () => loadPage(this.env, run, { page, after: from, upTo: start.upToOrderId }));
      if (loaded.stopped !== null) return loaded.stopped;
      pages.push(loaded.totals);
      ({ after, more } = loaded);
    }

    // SAFE TO REPEAT: arithmetic on saved results, so the answer is the same.
    const totals = await step.do("compute-totals", async () => combinePages(pages, periodOf(run)));

    return (await step.do("save-report", DATABASE_STEP, () => saveReport(this.env, run, totals))).status;
  }

  // Null when the user said yes, or the status the report was left in. It
  // waits like the approval below. The event says only "look now": the answer
  // is in Neon, so the timeout looks there too, in case the event got lost.
  private async waitForAnswer(run: ReportRun, step: WorkflowStep, confirm: "wait" | "answered"): Promise<string | null> {
    let woke: "event" | "timeout" | "error" = "event";
    let problem: unknown = new Error("The run was woken without a saved answer");
    if (confirm === "wait") {
      try {
        await step.waitForEvent("wait-for-answer", { type: ANSWER_EVENT, timeout: ANSWER_TIMEOUT });
      } catch (error) {
        woke = isTimeout(error) ? "timeout" : "error";
        problem = error;
      }
    }
    const { stopped } = await step.do("read-answer", DATABASE_STEP, () => readAnswer(this.env, run, woke));
    // Not an answer and not a timeout either: a failure.
    if (stopped === "awaiting_input") throw problem;
    return stopped;
  }

  // WHILE IT WAITS nothing runs: Cloudflare keeps the saved step results, puts
  // the instance to sleep and wakes it for the event or the timeout. A waiting
  // run uses no CPU and holds no database connection, and a deploy or a crash
  // in between doesn't matter. An approval sent a moment before the wait
  // begins is kept for it. A second approval is never read.
  private async waitAndPublish(run: ReportRun, step: WorkflowStep): Promise<{ status: string }> {
    let event;
    try {
      event = await step.waitForEvent<Approval>("wait-for-approval", { type: APPROVAL_EVENT, timeout: APPROVAL_TIMEOUT });
    } catch (error) {
      const ended = await step.do("mark-expired", DATABASE_STEP, () => expireReport(this.env, run, isTimeout(error)));
      // Not a timeout after all: a failure, and never "nobody approved".
      if (ended.status === "awaiting_approval") throw error;
      return ended;
    }
    // The type above is only a promise, so the payload is checked. approve_report
    // is the only sender in this code; an event of another shape names no
    // approver, so the publish step refuses it.
    const sent = approval.safeParse(event.payload);
    const approverId = sent.success ? sent.data.approverId : null;
    return step.do("publish", DATABASE_STEP, () => publishReport(this.env, run, approverId));
  }
}
