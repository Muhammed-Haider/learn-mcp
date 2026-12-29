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

// An MCP elicitation form: one checkbox. It isn't in "required", because clients
// differ there: some leave an unticked box out of their answer. So a missing
// box counts as no (formAnswer, below).
// https://claude.com/docs/connectors/building/elicitation
export function confirmationForm(period: string, monthCount: number, orders: number) {
  return {
    method: "elicitation/create",
    params: {
      mode: "form",
      message: `This sales report would cover ${monthCount} months, ${period}, with ${orders.toLocaleString("en-US")} orders. That is more than a year. Do you want to make it?`,
      requestedSchema: {
        type: "object",
        properties: { confirm: { type: "boolean", title: "Make this report", description: "Tick to build the report. If you send the form with this unticked, the report is cancelled." } },
      },
    },
  };
}

// What the client sends back. "decline" and "cancel" (the form was closed)
// need no content. "accept" means yes only with the box ticked: without it, or
// without any content, it is a no.
export const formAnswer = z.discriminatedUnion("action", [
  z.looseObject({ action: z.literal("accept"), content: z.looseObject({ confirm: z.boolean().optional() }).optional() }),
  z.looseObject({ action: z.literal("decline") }),
  z.looseObject({ action: z.literal("cancel") }),
]);
