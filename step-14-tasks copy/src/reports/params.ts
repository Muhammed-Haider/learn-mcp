import { z } from "zod";
import { isCalendarYear, MAX_MONTHS, type Period } from "./period";

// What a run of the Workflow is started with. Params are saved with the run and
// may be read much later, by a newer version of this code, so they are checked
// like any other input.
//
// No role: a role captured now could be out of date by the time a step runs.
// Each step that needs it reads the current one. The report's id is not here
// either: it is the instance's own id, so the two can't disagree.
export const reportParams = z.strictObject({
  v: z.literal(1),
  // Which company and user this work is for (step 7), from the verified token.
  tenant: z.strictObject({ orgId: z.string().min(1), userId: z.string().min(1), requestId: z.string().min(1) }),
  year: z.number().int().min(2000).max(2100),
  // Since step 14. Left out for a calendar year, as in every run before it.
  firstMonth: z.number().int().min(1).max(12).optional(),
  monthCount: z.number().int().min(1).max(MAX_MONTHS).optional(),
});

export type ReportParams = z.infer<typeof reportParams>;

// One report, as every step gets it: its params and its id.
export type ReportRun = ReportParams & { reportId: string };

export const periodOf = ({ year, firstMonth = 1, monthCount = 12 }: ReportParams): Period => ({ year, firstMonth, monthCount });
// The part of a run's params that says which months.
export const periodParams = (p: Period): Pick<ReportParams, "year" | "firstMonth" | "monthCount"> => (isCalendarYear(p) ? { year: p.year } : p);
