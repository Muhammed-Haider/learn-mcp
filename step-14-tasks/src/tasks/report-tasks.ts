import { type CallToolResult, ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import { type DetailedTask, type Task, TasksExtension, type TaskStore } from "@modelcontextprotocol/server/ext/tasks";
import { z } from "zod";
import type { Db } from "../db/client";
import { logToolFailure } from "../log";
import { ANSWER_EVENT, CONFIRM_KEY, confirmationForm, formAnswer } from "../reports/confirmation";
import type { ReportParams } from "../reports/params";
import { periodInWords, periodMonths } from "../reports/period";
import { progressInWords, shorten, summaryInWords } from "../reports/present";
import { type ReportRow, readOwnReport, rowPeriod } from "../reports/read";
import { cancelReport, endReport, saveAnswer } from "../reports/reports";
import { runState } from "../reports/run-state";
import { END_REASONS } from "../reports/steps";
import type { TenantContext } from "../tenant/context";

// Sales reports as MCP tasks (step 14). The SDK's TasksExtension speaks the
// protocol: tasks/get, tasks/update, tasks/cancel, and the check that the
// client declared Tasks. This file is where it keeps its tasks, and that is
// nothing new: a task IS a row in `reports`, and
//
//   task ID = report ID = Workflow instance ID
//
// so any copy of this stateless Worker can answer for any task.
//
// NEON FIRST, THEN THE WORKFLOW, in every method: the row says whose task it
// is, and what is written there can't be undone by a late step of the run.

// Rows are never deleted, so a task doesn't run out.
const TTL_MS = null;
const POLL_INTERVAL_MS = 5000;

// What generate_sales_report hands over: a report whose row and run exist.
const taskContext = z.object({ reportId: z.uuid() });

export function reportTasks(db: Db, workflow: Pick<Workflow<ReportParams>, "get">, ctx: TenantContext): TasksExtension {
  return new TasksExtension(reportTaskStore(db, workflow, ctx), {
    defaultTtlMs: TTL_MS,
    defaultPollIntervalMs: POLL_INTERVAL_MS,
    // The SDK's own idea of the caller is the OAuth client and user. It knows
    // nothing about companies, and one person can be in two.
    principal: () => JSON.stringify([ctx.orgId, ctx.userId]),
  });
}

// Built for each request, like the server itself. Company and user come from
// this request's verified token (`ctx`), and that the user is still a member
// was checked on this request too (src/tenant/resolve.ts). So the store can't
// be asked about anyone else's tasks, whatever the request says.
export function reportTaskStore(db: Db, workflow: Pick<Workflow<ReportParams>, "get">, ctx: TenantContext): TaskStore {
  // undefined becomes "Task not found", in the same words for a made-up ID, a
  // malformed one, another company's and a colleague's. For an admin too: a
  // task belongs to the person who started it, and admins see colleagues'
  // reports with get_report_status.
  async function find(taskId: string): Promise<ReportRow | undefined> {
    if (!z.uuid().safeParse(taskId).success) return undefined;
    return (await db((client) => readOwnReport(client, ctx.orgId, ctx.userId, taskId))) ?? undefined;
  }

  // "Task not found" would tell the client to give up, so a database that
  // doesn't answer must never look like that.
  async function retryable<T>(method: string, work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof ProtocolError) throw error; // already says what to do
      logToolFailure(ctx, method, error);
      throw new ProtocolError(ProtocolErrorCode.InternalError, "The sales database didn't respond, so try the same request again in a few seconds.");
    }
  }

  return {
    // The row and the run were made before this (src/tools/start-report.ts).
    // Reading the row back proves that a tasks/get right after this finds it.
    create: ({ context }) =>
      retryable("tasks/create", async () => {
        const row = await find(taskContext.parse(context).reportId);
        if (!row) throw new Error("The report's row is missing");
        // Never a finished status, even if the run has ended by now: only
        // tasks/get can carry the form or the result, and it comes next.
        return { ...commonFields(row), status: "working" as const, statusMessage: workingMessage(row) };
      }),

    get: (taskId) =>
      retryable("tasks/get", async () => {
        const row = await find(taskId);
        if (!row) return undefined;
        if ((row.status === "running" || row.status === "awaiting_input") && (await runState(workflow, row.id)) === "broken") {
          // Write it down BEFORE saying so. A task that was called failed must
          // stay failed, so the next start has to make a new report.
          await db((client) => endReport(client, ctx.orgId, row.id, "failed", END_REASONS.brokeOff), { write: true });
          const ended = await find(taskId);
          return ended && toTask(ended);
        }
        return toTask(row);
      }),

    // The user's answer to the form. The first valid one counts; answers to
    // other keys, or to a question that is no longer open, are ignored, as the
    // protocol asks.
    update: (taskId, inputResponses) =>
      retryable("tasks/update", async () => {
        const row = await find(taskId);
        if (!row) return false;
        if (row.status !== "awaiting_input" || !Object.hasOwn(inputResponses, CONFIRM_KEY)) return true;
        const response = formAnswer.safeParse(inputResponses[CONFIRM_KEY]);
        if (!response.success) {
          throw new ProtocolError(ProtocolErrorCode.InvalidParams, `inputResponses["${CONFIRM_KEY}"] must be an elicitation result: an action, and for "accept" the content { "confirm": true } to go on; false or no "confirm" cancels.`);
        }
        const yes = response.data.action === "accept" && response.data.content?.confirm === true;
        await db((client) => saveAnswer(client, ctx.orgId, row.id, ctx.userId, yes ? "accepted" : "declined"), { write: true });
        // Also when an earlier answer was already saved: its wake-up may have
        // failed, and a second one does no harm. The run reads Neon.
        try {
          await (await workflow.get(row.id)).sendEvent({ type: ANSWER_EVENT, payload: {} });
        } catch (error) {
          // Cancelled, or already answered and read: nothing is left to wake.
          if ((await find(taskId))?.status !== "awaiting_input") return true;
          logToolFailure(ctx, "tasks/update", error);
          throw new ProtocolError(ProtocolErrorCode.InternalError, "The answer is saved, but the report's work couldn't be woken. Send the same answer again in a few seconds.");
        }
        return true;
      }),

    cancel: (taskId) =>
      retryable("tasks/cancel", async () => {
        const row = await find(taskId);
        if (!row) return false;
        if (row.status === "running" || row.status === "awaiting_input") {
          await db((client) => cancelReport(client, ctx.orgId, row.id, END_REASONS.cancelledByUser), { write: true });
        }
        // Read again: the draft may have been saved in the meantime, and then
        // the task is completed and its run, which waits for an admin's
        // approval, must live. For a cancelled task this also gives a
        // terminate that failed earlier another try.
        if ((await find(taskId))?.status === "cancelled") await terminate(row.id);
        return true;
      }),
  };

  // Best effort. If it fails the run goes on, but it can't bring the report
  // back: every step changes only a report that hasn't ended, and stops there.
  async function terminate(id: string): Promise<void> {
    try {
      const instance = await workflow.get(id);
      const { status } = await instance.status();
      if (status === "complete" || status === "errored" || status === "terminated") return;
      await instance.terminate();
    } catch (error) {
      logToolFailure(ctx, "tasks/cancel", error);
    }
  }
}

function commonFields(row: ReportRow): Pick<Task, "taskId" | "createdAt" | "lastUpdatedAt" | "ttlMs" | "pollIntervalMs"> {
  return { taskId: row.id, createdAt: row.started_at, lastUpdatedAt: row.updated_at, ttlMs: TTL_MS, pollIntervalMs: POLL_INTERVAL_MS };
}

const nameOf = (row: ReportRow) => periodInWords(rowPeriod(row));

// Tasks have no progress number, only this sentence. The Workflow's steps save
// what it says.
function workingMessage(row: ReportRow): string {
  if (row.status === "awaiting_input") {
    return row.answer ? `The ${nameOf(row)} report was answered, and the answer is being handled.` : `The ${nameOf(row)} report waits for the user to confirm the long period.`;
  }
  const step = `The ${nameOf(row)} report is being built: ${progressInWords(row)}.`;
  return row.quiet ? `${step} It hasn't moved for over 10 minutes; calling generate_sales_report again with the same months continues it.` : step;
}

// A finished task never changes. So the task is about BUILDING the report, and
// is done once the draft is saved. What happens to the draft afterwards, an
// approval within 7 days or none, is get_report_status's business.
export function toTask(row: ReportRow): DetailedTask {
  const task = commonFields(row);
  // First, whatever the status is now: a saved draft stays the result.
  if (row.summary) return { ...task, status: "completed", statusMessage: `The draft of the ${nameOf(row)} report is saved.`, result: draftResult(row, row.summary) };
  // Only until it is answered. After that the same form must not come back,
  // even if the run hasn't read the answer yet.
  if (row.status === "awaiting_input" && row.answer === null) {
    const form = confirmationForm(nameOf(row), row.month_count, row.order_count ?? 0);
    return { ...task, status: "input_required", statusMessage: workingMessage(row), inputRequests: { [CONFIRM_KEY]: form } };
  }
  if (row.status === "running" || row.status === "awaiting_input") return { ...task, status: "working", statusMessage: workingMessage(row) };

  const reason = row.end_reason ?? "The report ended without a reason.";
  if (row.status === "cancelled") return { ...task, status: "cancelled", statusMessage: reason };
  // "failed" means that the server broke down. "No orders in that period" and
  // "no longer a member" are answers, so they come back the way a tool's own
  // errors do: a completed task whose result has isError.
  if (reason === END_REASONS.keptFailing || reason === END_REASONS.brokeOff) {
    return { ...task, status: "failed", statusMessage: reason, error: { code: ProtocolErrorCode.InternalError, message: reason } };
  }
  return { ...task, status: "completed", statusMessage: reason, result: { isError: true, content: [{ type: "text", text: `The ${nameOf(row)} report wasn't made. ${reason}` }] } };
}

// Only from fields that don't change once the draft is saved. Never the
// approval's state: this same result is read again after it.
function draftResult(row: ReportRow, stored: NonNullable<ReportRow["summary"]>): CallToolResult & Record<string, unknown> {
  const summary = shorten(stored, rowPeriod(row));
  return {
    content: [{
      type: "text",
      text:
        `This is the DRAFT of the ${nameOf(row)} sales report, run ${row.id}, as it was saved. An admin must approve it with approve_report before it is published, ` +
        `so don't call it final. get_report_status with this run ID says whether that has happened.\n${summaryInWords(summary)}`,
    }],
    structuredContent: { run_id: row.id, ...periodMonths(rowPeriod(row)), status: "draft", summary },
  };
}
