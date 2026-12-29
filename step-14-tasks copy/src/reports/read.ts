import type pg from "pg";
import type { Period } from "./period";
import type { Answer, ReportStatus, StoredSummary } from "./reports";

export interface ReportRow {
  id: string;
  started_by: string;
  year: number;
  first_month: number;
  month_count: number;
  order_count: number | null;
  orders_read: number;
  answer: Answer | null;
  status: ReportStatus;
  current_step: string;
  end_reason: string | null;
  summary: StoredSummary | null;
  started_at: string;
  updated_at: string;
  published_at: string | null;
  // No step has finished for 10 minutes: longer than a step's retries take.
  quiet: boolean;
}

export const rowPeriod = (row: Pick<ReportRow, "year" | "first_month" | "month_count">): Period => ({ year: row.year, firstMonth: row.first_month, monthCount: row.month_count });

const COLUMNS = `
         report_id::text AS id, started_by, year, first_month, month_count, order_count, orders_read, answer, status, current_step, end_reason, summary,
         to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS started_at,
         to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS updated_at,
         CASE WHEN status = 'published' THEN to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') END AS published_at,
         updated_at < now() - interval '10 minutes' AS quiet`;

// $2 is the user from the verified token and $4 whether they are an admin NOW.
// A person sees their own reports, an admin every report of the company, and
// everyone a published one. Anything else is simply not found, so the reply
// can't confirm that it exists. $3 null means the user's own latest.
const READ_REPORT = `
  SELECT ${COLUMNS}
    FROM reports
   WHERE org_id = $1
     AND (   ($3::uuid IS NULL AND started_by = $2)
          OR (report_id = $3::uuid AND (started_by = $2 OR status = 'published' OR $4::boolean)))
   ORDER BY created_at DESC
   LIMIT 1`;

export async function readReport(
  client: pg.Client,
  orgId: string,
  { userId, isAdmin, reportId }: { userId: string; isAdmin: boolean; reportId: string | null },
): Promise<ReportRow | null> {
  return (await client.query<ReportRow>(READ_REPORT, [orgId, userId, reportId, isAdmin])).rows[0] ?? null;
}

// For tasks (step 14): only the person who started the report, admin or not,
// and published or not. A task handle is that person's own.
const READ_OWN_REPORT = `
  SELECT ${COLUMNS}
    FROM reports
   WHERE org_id = $1 AND started_by = $2 AND report_id = $3::uuid`;

export async function readOwnReport(client: pg.Client, orgId: string, userId: string, reportId: string): Promise<ReportRow | null> {
  return (await client.query<ReportRow>(READ_OWN_REPORT, [orgId, userId, reportId])).rows[0] ?? null;
}
