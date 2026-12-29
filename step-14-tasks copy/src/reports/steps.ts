import type { Db } from "../db/client";
import { logReportStep } from "../log";
import { companyDb, lookupRole } from "../tenant/resolve";
import { APPROVAL_TIMEOUT } from "./approval";
import { ANSWER_TIMEOUT } from "./confirmation";
import { periodOf, type ReportRun } from "./params";
import { isLong } from "./period";
import {
  askForConfirmation, cancelReport, endReport, freezeOrders, lockReport, publishDraft, readPage, readSavedAnswer, type ReportStatus, resumeReport, saveDraft, setCurrentStep,
  waitIsOver,
} from "./reports";
import type { PageTotals, ReportTotals } from "./totals";

// What each step of the Workflow does (src/reports/workflow.ts puts them in
// order). A step can run more than once: it may fail halfway, or finish and
// lose its answer on the way back. So each one is ONE transaction that gives
// the same result again, and the comment on each says why.
//
// Each step finds the company's database again through the step 7 router and
// opens and closes its own connection: a run can sleep between two steps and
// wake up in another copy of the Worker, where an open connection is gone.

// The free plan allows 50 subrequests, and a step opens two connections: one to
// ask the router, one for the work. 20 pages of 1,000 orders use 40, which
// leaves room for the other steps.
export const PAGE_SIZE = 1000;
export const MAX_ORDERS = 20_000;

// Fixed sentences: an error's own message could hold details of the database.
export const END_REASONS = {
  notAMember: "The person who started this report is no longer a member of the company, so it was stopped.",
  noOrders: "The company has no orders in that period, so there is nothing to report.",
  tooManyOrders: `The period has more than ${MAX_ORDERS} orders, which is the most one report can cover.`,
  approverNotAdmin: "The person who approved this report is no longer an admin of the company, so it wasn't published.",
  notApprovedInTime: "No admin approved the report within 7 days, so it wasn't published.",
  cancelledByUser: "The user cancelled this report before it was finished.",
  declined: "The user chose not to make a report over this long a period, so it was cancelled.",
  notAnswered: "Nobody confirmed the long period within 24 hours, so the report was cancelled.",
  answerNotTheirs: "The answer didn't come from the person who started this report, so it was cancelled.",
  brokeOff: "The report's work stopped unexpectedly, so it wasn't finished and nothing was published.",
  keptFailing: "The report couldn't be finished, because a step kept failing. Nothing was published. Start it again later.",
} as const;

// A stop is an answer, not an error: trying again would end the same way, so
// it must not use up retries. "not_found" means no report by that id for this
// company and user.
export type Stopped = { stopped: ReportStatus | "not_found" };

// Must the user confirm first? "answered": they have, but the run was started
// over before it could read that, so there is no event left to wait for.
export type Confirm = "no" | "wait" | "answered";

// check-start: is the starter still a member, which orders count, and is the
// period so long that the user must confirm it?
// SAFE TO REPEAT: the newest order's id is saved on the row the first time and
// reused after that, so a second try covers the same orders. The question is
// only asked while it has no answer.
export async function checkStart(env: Env, run: ReportRun): Promise<Stopped | { stopped: null; upToOrderId: string; confirm: Confirm }> {
  const { tenant: { orgId, userId }, reportId } = run;
  const db = await companyDb(env, orgId);
  return logged(run, "check-start", () => db(async (client) => {
    const status = await lockReport(client, orgId, reportId, userId);
    if (status !== "running" && status !== "awaiting_input") return { stopped: status ?? "not_found" };
    // The params say who started the report, not what they may do now.
    if (!(await lookupRole(env.AUTH_DB, userId, orgId))) {
      await endReport(client, orgId, reportId, "refused", END_REASONS.notAMember);
      return { stopped: "refused" as const };
    }
    const { upToOrderId, orders } = await freezeOrders(client, orgId, reportId, periodOf(run));
    if (orders === 0 || orders > MAX_ORDERS) {
      await endReport(client, orgId, reportId, "failed", orders === 0 ? END_REASONS.noOrders : END_REASONS.tooManyOrders);
      return { stopped: "failed" as const };
    }
    const { answer } = await readSavedAnswer(client, orgId, reportId);
    if (status === "awaiting_input") return { stopped: null, upToOrderId, confirm: answer === null ? ("wait" as const) : ("answered" as const) };
    // An answer on a report that runs: it was confirmed when it was started,
    // by a client that can't show a form, or before the run was started over.
    if (isLong(periodOf(run)) && answer === null) {
      await askForConfirmation(client, orgId, reportId);
      return { stopped: null, upToOrderId, confirm: "wait" as const };
    }
    await setCurrentStep(client, orgId, reportId, "load-page-1", 0);
    return { stopped: null, upToOrderId, confirm: "no" as const };
  }, { write: true }));
}

// read-answer: the user answered, or the wait ended without an answer.
// The answer is read here, from Neon, and not from the event. It may have
// waited for hours, so the person's membership is looked up now, right before
// the work goes on: someone who was removed in the meantime gets nothing more
// done in the company's name. If that can't be read, it throws and the step is
// tried again: it never goes on with a guess.
// SAFE TO REPEAT: it only changes a report that awaits an answer. A second try
// finds it running or cancelled; "running" with the answer saved means go on.
export async function readAnswer(env: Env, run: ReportRun, woke: "event" | "timeout" | "error"): Promise<Stopped | { stopped: null }> {
  const { tenant: { orgId, userId }, reportId } = run;
  const db = await companyDb(env, orgId);
  return logged(run, "read-answer", () => db(async (client) => {
    const status = await lockReport(client, orgId, reportId, userId);
    const { answer, answeredBy } = await readSavedAnswer(client, orgId, reportId);
    if (status === "running" && answer === "accepted") return { stopped: null };
    if (status !== "awaiting_input") return { stopped: status ?? "not_found" };
    const cancel = async (reason: string) => {
      await cancelReport(client, orgId, reportId, reason);
      return { stopped: "cancelled" as const };
    };
    if (!(await lookupRole(env.AUTH_DB, userId, orgId))) return cancel(END_REASONS.notAMember);
    if (answer === null) {
      const over = woke === "timeout" || (woke === "error" && (await waitIsOver(client, orgId, reportId, "awaiting_input", ANSWER_TIMEOUT)));
      // Still waiting: something else ended the wait. The Workflow decides.
      return over ? cancel(END_REASONS.notAnswered) : { stopped: status };
    }
    if (answeredBy !== userId) return cancel(END_REASONS.answerNotTheirs);
    if (answer === "declined") return cancel(END_REASONS.declined);
    await resumeReport(client, orgId, reportId);
    return { stopped: null };
  }, { write: true }));
}

export type LoadedPage = { stopped: null; totals: PageTotals; after: string; more: boolean };

// load-page-N: the totals of the next orders after `after`.
// SAFE TO REPEAT: the same start, end and size pick the same orders, and it
// changes nothing but the row's current step, which it sets rather than counts.
export async function loadPage(
  env: Env,
  run: ReportRun,
  { page, after, upTo }: { page: number; after: string; upTo: string },
): Promise<Stopped | LoadedPage> {
  const { tenant: { orgId, userId }, reportId } = run;
  // Smaller in the tests, so 184 demo orders make several pages.
  const size = Number(env.REPORT_PAGE_SIZE) || PAGE_SIZE;
  const db = await companyDb(env, orgId);
  return logged(run, `load-page-${page}`, () => db(async (client) => {
    const status = await lockReport(client, orgId, reportId, userId);
    if (status !== "running") return { stopped: status ?? "not_found" };
    const { orders, lastOrderId, totals } = await readPage(client, orgId, { period: periodOf(run), after, upTo, size });
    // Decided here and saved with the page. Decided later, from the page size
    // of a newer deploy, a run could stop too early.
    const more = orders === size;
    await setCurrentStep(client, orgId, reportId, more ? `load-page-${page + 1}` : "compute-totals", (page - 1) * size + orders);
    return { stopped: null, totals, after: lastOrderId ?? after, more };
  }, { write: true }));
}

// save-report: the draft, ready for an admin.
// SAFE TO REPEAT: it only changes a report that is still running. A second try
// finds it awaiting approval and leaves it alone.
export async function saveReport(env: Env, run: ReportRun, totals: ReportTotals): Promise<{ status: ReportStatus | "not_found" }> {
  const { tenant: { orgId, userId }, reportId, year } = run;
  const db = await companyDb(env, orgId);
  return logged(run, "save-report", () => db(async (client) => {
    const status = await lockReport(client, orgId, reportId, userId);
    if (status !== "running") return { status: status ?? "not_found" };
    // Again, right before the write: the pages may have taken a while.
    if (!(await lookupRole(env.AUTH_DB, userId, orgId))) {
      await endReport(client, orgId, reportId, "refused", END_REASONS.notAMember);
      return { status: "refused" as const };
    }
    await saveDraft(client, orgId, reportId, year, totals);
    return { status: "awaiting_approval" as const };
  }, { write: true }));
}

// publish: the approved draft, for the whole company.
// The approval may be older than somebody's rights, so both people are looked
// up in the membership table here, right before the write and while the
// report's row is locked. If a role can't be read, that throws and the step is
// tried again: it never publishes on a guess.
// SAFE TO REPEAT: it only changes a report that awaits approval. A second try
// finds it published and leaves it, with its approver and time, as it is.
export async function publishReport(env: Env, run: ReportRun, approverId: string | null): Promise<{ status: ReportStatus | "not_found" }> {
  const { tenant: { orgId, userId }, reportId } = run;
  const db = await companyDb(env, orgId);
  return logged(run, "publish", () => db(async (client) => {
    const status = await lockReport(client, orgId, reportId, userId);
    if (status !== "awaiting_approval") return { status: status ?? "not_found" };
    const [approverRole, starterRole] = await Promise.all([
      approverId === null ? null : lookupRole(env.AUTH_DB, approverId, orgId),
      lookupRole(env.AUTH_DB, userId, orgId),
    ]);
    if (approverId === null || approverRole !== "admin" || starterRole === null) {
      await endReport(client, orgId, reportId, "refused", starterRole === null ? END_REASONS.notAMember : END_REASONS.approverNotAdmin);
      return { status: "refused" as const };
    }
    await publishDraft(client, orgId, reportId, approverId);
    return { status: "published" as const };
  }, { write: true }));
}

// mark-expired: nobody approved it in time. If the wait's error didn't clearly
// say that it timed out, the draft's age decides. A younger draft is left as it
// is and "awaiting_approval" returned: then something else ended the wait.
// SAFE TO REPEAT: it only changes a report that awaits approval.
export async function expireReport(env: Env, run: ReportRun, surelyTimedOut: boolean): Promise<{ status: ReportStatus | "not_found" }> {
  const { tenant: { orgId, userId }, reportId } = run;
  const db = await companyDb(env, orgId);
  return logged(run, "mark-expired", () => db(async (client) => {
    const status = await lockReport(client, orgId, reportId, userId);
    if (status !== "awaiting_approval") return { status: status ?? "not_found" };
    if (!surelyTimedOut && !(await waitIsOver(client, orgId, reportId, "awaiting_approval", APPROVAL_TIMEOUT))) return { status };
    await endReport(client, orgId, reportId, "expired", END_REASONS.notApprovedInTime);
    return { status: "expired" as const };
  }, { write: true }));
}

// record-failure: the retries ran out, so say so where the user can see it.
// No membership check on purpose: it adds no business data.
// SAFE TO REPEAT: it only changes a report that hasn't ended, so it can't undo
// a publish that worked but lost its answer.
export async function recordFailure(env: Env, run: ReportRun): Promise<{ recorded: true }> {
  const { orgId } = run.tenant;
  const db: Db = await companyDb(env, orgId);
  return logged(run, "record-failure", async () => {
    await db((client) => endReport(client, orgId, run.reportId, "failed", END_REASONS.keptFailing), { write: true });
    return { recorded: true as const };
  });
}

// One log line when a step's work is committed.
async function logged<T extends object>(run: ReportRun, step: string, work: () => Promise<T>): Promise<T> {
  const result = await work();
  const outcome = "stopped" in result ? result.stopped : "status" in result ? result.status : null;
  logReportStep(run.tenant, run.reportId, step, typeof outcome === "string" ? outcome : "done");
  return result;
}
