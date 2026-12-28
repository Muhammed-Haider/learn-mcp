import { type CallToolResult, ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import { type DetailedTask, type Task, TasksExtension, type TaskStore } from "@modelcontextprotocol/server/ext/tasks";
import { z } from "zod";
import type { Db } from "../db/client";
import { logToolFailure } from "../log";
import type { ReportParams } from "../reports/params";
import { shorten, stepInWords, summaryInWords } from "../reports/present";
import { type ReportRow, readOwnReport } from "../reports/read";
import { endReport } from "../reports/reports";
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
// this request's verified token (`ctx`), so the store can't be asked about
// anyone else's tasks, whatever the request says.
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
      logToolFailure(ctx, method, error);
      throw new ProtocolError(ProtocolErrorCode.InternalError, "The sales database didn't respond. The task itself isn't affected: try the same request again in a few seconds.");
    }
  }

  return {
    // The row and the run were made before this (src/tools/start-report.ts).
    // Reading the row back proves that a tasks/get right after this finds it.
    create: ({ context }) =>
      retryable("tasks/create", async () => {
        const row = await find(taskContext.parse(context).reportId);
        if (!row) throw new Error("The report's row is missing");
        // Always "working", even if the run has ended by now: only tasks/get
        // can carry a result, and the client asks for it next.
        return { ...commonFields(row), status: "working" as const, statusMessage: workingMessage(row) };
      }),

    get: (taskId) =>
      retryable("tasks/get", async () => {
        const row = await find(taskId);
        if (!row) return undefined;
        if (row.status === "running" && (await runState(workflow, row.id)) === "broken") {
          // Write it down BEFORE saying so. A task that was called failed must
          // stay failed, so the next start has to make a new report.
          await db((client) => endReport(client, ctx.orgId, row.id, "failed", END_REASONS.brokeOff), { write: true });
          const ended = await find(taskId);
          return ended && toTask(ended);
        }
        return toTask(row);
      }),

    // Nothing asks the user a question yet, so there is nothing to answer.
    // Prompt 4 adds that.
    update: (taskId) => retryable("tasks/update", async () => (await find(taskId)) !== undefined),

    // Only acknowledged: the work goes on. The protocol allows that, but it
    // isn't what a user expects. Prompt 4 makes it stop the Workflow run.
    cancel: (taskId) => retryable("tasks/cancel", async () => (await find(taskId)) !== undefined),
  };
}

function commonFields(row: ReportRow): Pick<Task, "taskId" | "createdAt" | "lastUpdatedAt" | "ttlMs" | "pollIntervalMs"> {
  return { taskId: row.id, createdAt: row.started_at, lastUpdatedAt: row.updated_at, ttlMs: TTL_MS, pollIntervalMs: POLL_INTERVAL_MS };
}

function workingMessage(row: ReportRow): string {
  const step = `The ${row.year} report is being built: ${stepInWords(row.current_step)}.`;
  return row.quiet ? `${step} It hasn't moved for over 10 minutes; calling generate_sales_report again with the same year continues it.` : step;
}

// A finished task never changes. So the task is about BUILDING the report, and
// is done once the draft is saved. What happens to the draft afterwards, an
// approval within 7 days or none, is get_report_status's business.
export function toTask(row: ReportRow): DetailedTask {
  const task = commonFields(row);
  // First, whatever the status is now: a saved draft stays the result.
  if (row.summary) return { ...task, status: "completed", statusMessage: `The draft of the ${row.year} report is saved.`, result: draftResult(row, row.summary) };
  if (row.status === "running") return { ...task, status: "working", statusMessage: workingMessage(row) };

  const reason = row.end_reason ?? "The report ended without a reason.";
  // "failed" means that the server broke down. "No orders in that year" and
  // "no longer a member" are answers, so they come back the way a tool's own
  // errors do: a completed task whose result has isError.
  if (reason === END_REASONS.keptFailing || reason === END_REASONS.brokeOff) {
    return { ...task, status: "failed", statusMessage: reason, error: { code: ProtocolErrorCode.InternalError, message: reason } };
  }
  return { ...task, status: "completed", statusMessage: reason, result: { isError: true, content: [{ type: "text", text: `The ${row.year} report wasn't made. ${reason}` }] } };
}

// Only from fields that don't change once the draft is saved. Never the
// approval's state: this same result is read again after it.
function draftResult(row: ReportRow, stored: NonNullable<ReportRow["summary"]>): CallToolResult & Record<string, unknown> {
  const summary = shorten(stored);
  return {
    content: [{
      type: "text",
      text:
        `This is the DRAFT of the ${row.year} sales report, run ${row.id}, as it was saved. An admin must approve it with approve_report before it is published, ` +
        `so don't call it final. get_report_status with this run ID says whether that has happened.\n${summaryInWords(summary)}`,
    }],
    structuredContent: { run_id: row.id, year: row.year, status: "draft", summary },
  };
}
