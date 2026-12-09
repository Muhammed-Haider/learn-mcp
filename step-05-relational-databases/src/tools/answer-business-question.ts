import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Caller } from "../auth/caller";
import type { Db } from "../db/client";
import { QUESTION_NAMES, QUESTIONS } from "../sales/questions";
import { databaseError, toolError } from "./errors";

// Answers one of ten named business questions about the caller's company.
// The model chooses the question by name; the SQL behind each name is fixed
// (src/sales/questions.ts) and the company comes from the verified token.

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const date = (which: string) =>
  z
    .string()
    .regex(ISO_DATE, `The ${which} date must look like 2026-03-31.`)
    // Round-trips the date, because Date.parse("2026-02-31") quietly rolls
    // over to March 3 instead of failing.
    .refine((d) => {
      const parsed = new Date(`${d}T00:00:00Z`);
      return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === d;
    }, `The ${which} date isn't a real calendar date.`)
    .optional();

const questionList = QUESTION_NAMES.map((name) => `${name}: ${QUESTIONS[name].answers}`).join("; ");

const cell = z.union([z.string(), z.number(), z.null()]);

export function registerAnswerBusinessQuestion(server: McpServer, db: Db, caller: Caller): void {
  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a business question",
      description:
        "Answer a question about the user's own company's sales from its database: pick the named question that fits, " +
        "optionally with a date range and a row limit. Use it for questions like 'who bought the most last month?', " +
        "'how did revenue change month by month?' or 'which products sell best?'. " +
        `The questions: ${questionList}. ` +
        "If none fits, say so instead of guessing; this tool can't run other queries. Amounts are in PKR.",
      inputSchema: z.object({
        question: z.enum(QUESTION_NAMES).describe("Which question to answer."),
        from: date("from").describe("First day to include, as YYYY-MM-DD. Leave out for no lower bound."),
        to: date("to").describe("Last day to include, as YYYY-MM-DD. Leave out for no upper bound."),
        limit: z
          .number()
          .int("The limit must be a whole number from 1 to 50.")
          .min(1, "The limit must be at least 1.")
          .max(50, "The limit can be at most 50.")
          .default(10)
          .describe("Most rows to return, from 1 to 50. Defaults to 10."),
      }),
      outputSchema: z.object({
        question: z.enum(QUESTION_NAMES),
        title: z.string(),
        from: z.string().nullable(),
        to: z.string().nullable(),
        rows: z.array(z.record(z.string(), cell)),
        truncated: z.boolean(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ question, from, to, limit }) => {
      if (from && to && from > to) {
        return toolError(`The from date (${from}) is after the to date (${to}). Swap them and call again.`);
      }
      const { title, sql } = QUESTIONS[question];
      let rows: Record<string, string | number | null>[];
      try {
        // One extra row tells us whether there are more than `limit`.
        rows = await db(async (client) => (await client.query(sql, [caller.orgId, from ?? null, to ?? null, limit + 1])).rows);
      } catch (error) {
        return databaseError("answer_business_question", error, "Try the same call again in a few seconds.");
      }

      const truncated = rows.length > limit;
      rows = rows.slice(0, limit);
      const period = from || to ? ` (${from ?? "start"} to ${to ?? "today"})` : "";
      const text =
        rows.length === 0
          ? `${title}${period}: no matching sales for this company.`
          : `${title}${period}:\n${toTable(rows)}` +
            (truncated ? `\nMore rows exist: call again with a higher limit (at most 50).` : "");
      return {
        content: [{ type: "text", text }],
        structuredContent: { question, title, from: from ?? null, to: to ?? null, rows, truncated },
      };
    },
  );
}

// A small Markdown table, so the model (and the user) can read the answer
// even in a client that ignores structuredContent.
function toTable(rows: Record<string, string | number | null>[]): string {
  const columns = Object.keys(rows[0] ?? {});
  const line = (cells: unknown[]) => `| ${cells.map((c) => String(c ?? "")).join(" | ")} |`;
  return [line(columns), line(columns.map(() => "---")), ...rows.map((r) => line(columns.map((c) => r[c])))].join("\n");
}
