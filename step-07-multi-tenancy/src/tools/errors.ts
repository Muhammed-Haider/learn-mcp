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

// When Neon can't be reached or a query fails. The error is logged for you,
// not shown to the model, because it means nothing to it (and could leak
// table names or connection details).
export function databaseError(ctx: TenantContext, tool: string, error: unknown, whatToDo: string) {
  logToolFailure(ctx, tool, error);
  return toolError(`The sales database didn't respond, so ${tool} couldn't finish. ${whatToDo}`);
}
