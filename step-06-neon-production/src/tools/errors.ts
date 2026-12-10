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
export function databaseError(tool: string, error: unknown, whatToDo: string) {
  console.error(`${tool}: database call failed`, logSafe(error));
  return toolError(`The sales database didn't respond, so ${tool} couldn't finish. ${whatToDo}`);
}

// What goes in the log: the error's kind, Postgres error code and message,
// never the whole error object. A Postgres error's `detail` can quote the
// row that failed ("Key (org_id, email)=(org-a, ali@example.com) already
// exists"), and logs are read by people and tools that must not see one
// company's customers (book lesson 19.10).
export function logSafe(error: unknown): { name: string; code?: string; message: string } {
  if (!(error instanceof Error)) return { name: "UnknownError", message: "a non-Error value was thrown" };
  const code = (error as { code?: unknown }).code;
  return { name: error.name, ...(typeof code === "string" && { code }), message: error.message };
}
