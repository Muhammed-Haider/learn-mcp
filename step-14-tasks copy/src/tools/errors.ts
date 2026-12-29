import type { TenantContext } from "../tenant/context";
import { logToolFailure } from "../log";

export { logSafe } from "../log";

// Tool errors the model can act on. A tool never throws for something the
// model can fix or retry: it returns isError with a message that says what
// went wrong and what to do next. (Invalid input never reaches a tool at all:
// the SDK checks it against the input schema and returns the schema's
// messages as an isError result, so those messages are written for the model.)

export function toolError(text: string) {
  return { isError: true as const, content: [{ type: "text" as const, text }] };
}

// The same words for a made-up run ID, another company's report, and a
// colleague's draft this user may not see (step 13).
export const REPORT_NOT_FOUND =
  "There is no report with that run ID that this user can see in this company. Check the ID: get_report_status without one shows the user's most recent report.";

// When Neon can't be reached or a query fails. The error is logged for you,
// not shown to the model, because it means nothing to it (and could leak
// table names or connection details).
export function databaseError(ctx: TenantContext, tool: string, error: unknown, whatToDo: string) {
  logToolFailure(ctx, tool, error);
  return toolError(`The sales database didn't respond, so ${tool} couldn't finish. ${whatToDo}`);
}
