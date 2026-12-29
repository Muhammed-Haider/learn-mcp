import { z } from "zod";

// The question a report over a long period waits on (step 14). The user's
// answer is saved in Neon first; this event only wakes the Workflow, which
// then reads the answer there. So the event carries nothing to trust.
export const ANSWER_EVENT = "report-answer";

// Waiting costs nothing, but the orders were counted when the question was
// asked, and starting again is easy. A day is enough to come back to it.
export const ANSWER_TIMEOUT = "24 hours";

// The question's key in the task. One question per task, so one fixed key.
export const CONFIRM_KEY = "confirm_long_report";

// An MCP elicitation form: one required yes or no.
export function confirmationForm(period: string, monthCount: number, orders: number) {
  return {
    method: "elicitation/create",
    params: {
      mode: "form",
      message: `This sales report would cover ${monthCount} months, ${period}, with ${orders.toLocaleString("en-US")} orders. That is more than a year. Do you want to make it?`,
      requestedSchema: {
        type: "object",
        properties: { confirm: { type: "boolean", title: "Make this report", description: "Yes builds the report. No cancels it." } },
        required: ["confirm"],
      },
    },
  };
}

// What the client sends back. "decline" and "cancel" (the form was closed)
// need no content; "accept" must say yes or no.
export const formAnswer = z.discriminatedUnion("action", [
  z.looseObject({ action: z.literal("accept"), content: z.looseObject({ confirm: z.boolean() }) }),
  z.looseObject({ action: z.literal("decline") }),
  z.looseObject({ action: z.literal("cancel") }),
]);
