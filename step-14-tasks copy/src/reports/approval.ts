import { z } from "zod";

// The approval a finished draft waits for. approve_report sends this event,
// and the Workflow (src/reports/workflow.ts) waits for one of this type.
export const APPROVAL_EVENT = "report-approval";

// WHO approved, not proof that they may: the event can be days old when it is
// used. The publish step looks up what that person may do at that moment.
export const approval = z.strictObject({
  approverId: z.string().min(1),
  requestId: z.string().min(1),
});
export type Approval = z.infer<typeof approval>;

// Long enough for an admin who is away for a few days. After that the draft's
// numbers are getting old, and a forgotten one would block its starter from
// making a new report for that year.
export const APPROVAL_TIMEOUT = "7 days";

// Did the wait run out, or did something else go wrong? Cloudflare's docs say
// only that a timeout throws. Its runtime names the error
// WorkflowTimeoutError ("Execution timed out after ..."); both are checked,
// because an error's name can get lost between two Workers. If neither fits,
// the mark-expired step decides by the draft's age instead.
export function isTimeout(error: unknown): boolean {
  return error instanceof Error && (error.name === "WorkflowTimeoutError" || /WorkflowTimeoutError|timed out/i.test(error.message));
}
