import type pg from "pg";
import type { ReportParams } from "./params";
import type { ReportStatus } from "./reports";

// Starting a report (step 13): first the row in Neon, then the Workflow run
// with the row's id. In that order, because a row without a run can be found
// and continued, while a run without a row would be work nobody can see.

// Writes nothing if this person already has an unfinished report for the year.
// The WHERE repeats the partial index's own (migration 0014), which is how
// Postgres knows which index is meant.
const INSERT_REPORT = `
  INSERT INTO reports (org_id, started_by, year) VALUES ($1, $2, $3)
  ON CONFLICT (org_id, started_by, year) WHERE status IN ('running', 'awaiting_approval') DO NOTHING
  RETURNING report_id::text AS id, status`;

const FIND_UNFINISHED = `
  SELECT report_id::text AS id, status FROM reports
   WHERE org_id = $1 AND started_by = $2 AND year = $3 AND status IN ('running', 'awaiting_approval')`;

export type RecordedReport = { id: string; status: ReportStatus; isNew: boolean };

// Call it inside a write transaction.
export async function recordReport(client: pg.Client, orgId: string, userId: string, year: number): Promise<RecordedReport> {
  // More than one round only if the unfinished report ends in between.
  for (let round = 0; round < 3; round++) {
    const inserted = (await client.query<{ id: string; status: ReportStatus }>(INSERT_REPORT, [orgId, userId, year])).rows[0];
    if (inserted) return { ...inserted, isNew: true };
    const unfinished = (await client.query<{ id: string; status: ReportStatus }>(FIND_UNFINISHED, [orgId, userId, year])).rows[0];
    if (unfinished) return { ...unfinished, isNew: false };
  }
  throw new Error("The report kept changing while it was being recorded");
}

// Makes sure the report's run exists and is going. Safe to call again: the run
// has the report's id, and Cloudflare never makes two runs with one id.
export async function ensureRun(workflow: Pick<Workflow<ReportParams>, "create" | "get">, reportId: string, params: ReportParams): Promise<void> {
  try {
    await workflow.create({ id: reportId, params });
  } catch (createError) {
    // Either the run exists already, which is fine, or creating it failed.
    // Looking for the run tells which, without relying on an error's wording.
    let instance: WorkflowInstance;
    let status: InstanceStatus["status"];
    try {
      instance = await workflow.get(reportId);
      ({ status } = await instance.status());
    } catch {
      throw createError;
    }
    // The run broke off without being able to say so in Neon. Start it over:
    // every step is safe to repeat, and check-start keeps the same orders.
    if (status === "errored" || status === "terminated") await instance.restart();
  }
}
