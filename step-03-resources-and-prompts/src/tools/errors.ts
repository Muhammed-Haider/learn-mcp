// Tool errors the model can act on. A tool never throws for something the
// model can fix or retry: it returns isError with a message that says what
// went wrong and what to do next. (Invalid input never reaches a tool at all:
// the SDK checks it against the input schema and returns the schema's
// messages as an isError result, so those messages are written for the model.)

export function toolError(text: string) {
  return { isError: true as const, content: [{ type: "text" as const, text }] };
}

// When Workers KV itself fails (a rare outage or timeout). The raw error is
// logged for you, not shown to the model, because it means nothing to it.
export function storageError(tool: string, error: unknown, whatToDo: string) {
  console.error(`${tool}: Workers KV call failed`, error);
  return toolError(`The notes store didn't respond, so ${tool} couldn't finish. ${whatToDo}`);
}
