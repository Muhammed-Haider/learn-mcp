import type pg from "pg";
import { LOCK_ORDER_NUMBERS } from "../sales/orders";
import type { FailedRow, GoodRow } from "./check-rows";
import type { ImportRow } from "./message";

// The imports table (migration 0013). As everywhere, the statements are fixed
// text, $1 is the company from the verified token, and row-level security
// filters by company as well.

export type ImportRecord = {
  import_id: string;
  started_by: string;
  status: "sending" | "queued";
  total_rows: number;
  // Unfinished a day after it started. See OVERDUE.
  overdue: boolean;
};

// The free plan keeps a queue message for 24 hours. An import still unfinished
// after that has probably lost its messages, so sending the same CSV again
// puts them back on the queue. If some were still there after all, no harm:
// the consumer skips rows that are done.
const OVERDUE = "created_at < now() - interval '24 hours'";

// Writes nothing if this company already has a live import of the same file.
// The WHERE repeats the partial index's own, which is how Postgres knows
// which index is meant.
const INSERT_IMPORT = `
  INSERT INTO imports (org_id, started_by, file_hash, total_rows)
  VALUES ($1, $2, $3, $4)
  ON CONFLICT (org_id, file_hash) WHERE status IN ('sending', 'queued') DO NOTHING
  RETURNING import_id::text AS import_id, started_by, status, total_rows, false AS overdue`;

// FOR UPDATE: a second call with the same file waits here until the first has
// decided, so two calls can't both replace the same import.
const FIND_LIVE_IMPORT = `
  SELECT import_id::text AS import_id, started_by, status, total_rows, ${OVERDUE} AS overdue
    FROM imports
   WHERE org_id = $1 AND file_hash = $2 AND status IN ('sending', 'queued')
     FOR UPDATE`;

const COUNT_DONE = `
  SELECT (SELECT count(*)::int FROM orders             WHERE org_id = $1 AND import_id = $2::uuid) AS saved,
         (SELECT count(*)::int FROM import_failed_rows WHERE org_id = $1 AND import_id = $2::uuid) AS failed`;
const MARK_REPLACED = `UPDATE imports SET status = 'replaced' WHERE org_id = $1 AND import_id = $2::uuid`;

// Only from "sending": by now the consumer may already have refused it.
const MARK_QUEUED = `UPDATE imports SET status = 'queued' WHERE org_id = $1 AND import_id = $2::uuid AND status = 'sending'`;

// Records a new import, or returns the live one this company already has for
// the same file. An old import whose rows ALL failed saved nothing, so it is
// marked replaced and a new one starts. Call it inside a write transaction.
export async function recordImport(
  client: pg.Client,
  orgId: string,
  { userId, fileHash, totalRows }: { userId: string; fileHash: string; totalRows: number },
): Promise<{ record: ImportRecord; isNew: boolean }> {
  // More than one round only if another call changes the import in between.
  for (let round = 0; round < 3; round++) {
    const inserted = (await client.query<ImportRecord>(INSERT_IMPORT, [orgId, userId, fileHash, totalRows])).rows[0];
    if (inserted) return { record: inserted, isNew: true };
    const live = (await client.query<ImportRecord>(FIND_LIVE_IMPORT, [orgId, fileHash])).rows[0];
    if (!live) continue;
    const { saved, failed } = (await client.query<{ saved: number; failed: number }>(COUNT_DONE, [orgId, live.import_id])).rows[0]!;
    if (failed < live.total_rows) {
      return { record: { ...live, overdue: live.overdue && saved + failed < live.total_rows }, isNew: false };
    }
    await client.query(MARK_REPLACED, [orgId, live.import_id]);
  }
  throw new Error("The import kept changing while it was being recorded");
}

export async function markQueued(client: pg.Client, orgId: string, importId: string): Promise<void> {
  await client.query(MARK_QUEUED, [orgId, importId]);
}

// SHA-256 of the rows as we read them, not of the raw text, so the same
// orders with other line endings or an extra line at the end still match.
export async function hashRows(rows: unknown): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(rows)));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

// --- get_import_status --------------------------------------------------------

// Caps that keep the reply small, however many rows failed.
export const FAILURE_GROUPS = 5;
export const ROWS_PER_GROUP = 10;

export interface ImportProgress {
  import_id: string;
  status: ImportStatus;
  refused_reason: string | null;
  total_rows: number;
  started_at: string;
  overdue: boolean;
  saved: number;
  failed: number;
  // How many different reasons there are; failures holds the commonest.
  reasons: number;
  failures: { reason: string; count: number; rows: number[] }[];
}

// One statement, so every number is from the same moment: with two, a row
// could be saved in between and the numbers wouldn't add up. $2 is the user
// from the verified token, so someone else's import is simply not found.
// $3 null means their latest. The keys of migration 0013 start with (org_id,
// import_id), so both counts read only this import's rows.
const IMPORT_PROGRESS = `
  WITH i AS (
    SELECT * FROM imports
     WHERE org_id = $1 AND started_by = $2 AND ($3::uuid IS NULL OR import_id = $3::uuid)
     ORDER BY created_at DESC, import_id
     LIMIT 1
  ), f AS (
    SELECT x.reason, count(*)::int AS count, min(x.row_no) AS first_row,
           (array_agg(x.row_no ORDER BY x.row_no))[1:$4::int] AS rows
      FROM import_failed_rows x JOIN i ON x.org_id = i.org_id AND x.import_id = i.import_id
     WHERE x.org_id = $1
     GROUP BY x.reason
  ), top AS (
    SELECT * FROM f ORDER BY count DESC, first_row LIMIT $5
  )
  SELECT i.import_id::text AS import_id, i.status, i.refused_reason, i.total_rows,
         to_char(i.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS started_at,
         i.${OVERDUE} AS overdue,
         (SELECT count(*)::int FROM orders o WHERE o.org_id = $1 AND o.import_id = i.import_id) AS saved,
         (SELECT coalesce(sum(count), 0)::int FROM f) AS failed,
         (SELECT count(*)::int FROM f) AS reasons,
         (SELECT coalesce(json_agg(json_build_object('reason', reason, 'count', count, 'rows', rows) ORDER BY count DESC, first_row), '[]') FROM top) AS failures
    FROM i`;

export async function readImportProgress(client: pg.Client, orgId: string, userId: string, importId: string | null): Promise<ImportProgress | null> {
  return (await client.query<ImportProgress>(IMPORT_PROGRESS, [orgId, userId, importId, ROWS_PER_GROUP, FAILURE_GROUPS])).rows[0] ?? null;
}

// --- the queue consumers ------------------------------------------------------

// Locks the import until the transaction ends. Two messages of one import, two
// copies of one message, or a late copy and the dead-letter consumer then take
// turns, so each sees what the other saved. Always taken BEFORE the
// order-number lock: two transactions that take locks in the same order can't
// wait for each other forever. The user is part of the question, so an import
// someone else started is simply not found.
const LOCK_IMPORT = `
  SELECT status FROM imports
   WHERE org_id = $1 AND import_id = $2::uuid AND started_by = $3
     FOR UPDATE`;

export type ImportStatus = "sending" | "queued" | "refused" | "replaced";

export async function lockImport(client: pg.Client, orgId: string, importId: string, userId: string): Promise<ImportStatus | null> {
  return (await client.query<{ status: ImportStatus }>(LOCK_IMPORT, [orgId, importId, userId])).rows[0]?.status ?? null;
}

const FIND_DONE_ROWS = `
  SELECT import_row AS row FROM orders WHERE org_id = $1 AND import_id = $2::uuid AND import_row = ANY ($3::int[])
  UNION ALL
  SELECT row_no FROM import_failed_rows WHERE org_id = $1 AND import_id = $2::uuid AND row_no = ANY ($3::int[])`;

// The rows that are neither saved nor failed yet. Call it holding the lock.
export async function rowsStillToDo(client: pg.Client, orgId: string, importId: string, rows: ImportRow[]): Promise<ImportRow[]> {
  const { rows: found } = await client.query<{ row: number }>(FIND_DONE_ROWS, [orgId, importId, rows.map((r) => r.row)]);
  const done = new Set(found.map((r) => r.row));
  return rows.filter((r) => !done.has(r.row));
}

// Orders and their lines in one statement, so 50 rows cost one round trip.
// The price is the file's, unlike create_order's: these orders were already
// agreed, perhaps at a price that has changed since. ON CONFLICT is the last
// guard: whatever goes wrong above, one row can't become two orders.
const INSERT_IMPORTED_ORDERS = `
  WITH input AS (
    SELECT * FROM unnest($3::int[], $4::date[], $5::bigint[], $6::bigint[], $7::int[], $8::numeric[])
      WITH ORDINALITY AS i(import_row, order_date, customer_id, product_id, quantity, unit_price, position)
  ), last AS (
    SELECT coalesce(max(substring(order_no FROM 4)::int), 0) AS n FROM orders WHERE org_id = $1
  ), numbered AS (
    SELECT input.*, last.n + position AS number FROM input CROSS JOIN last
  ), new_orders AS (
    INSERT INTO orders (org_id, order_no, customer_id, order_date, import_id, import_row)
    SELECT $1, 'SO-' || CASE WHEN number < 10000 THEN lpad(number::text, 4, '0') ELSE number::text END,
           customer_id, order_date, $2::uuid, import_row
      FROM numbered
     ORDER BY position
    ON CONFLICT (org_id, import_id, import_row) DO NOTHING
    RETURNING order_id, import_row
  )
  INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
  SELECT $1, new_orders.order_id, input.product_id, input.quantity, input.unit_price
    FROM new_orders JOIN input USING (import_row)`;

export async function saveOrders(client: pg.Client, orgId: string, importId: string, rows: GoodRow[]): Promise<void> {
  if (rows.length === 0) return;
  await client.query(LOCK_ORDER_NUMBERS, [orgId]);
  await client.query(INSERT_IMPORTED_ORDERS, [
    orgId,
    importId,
    rows.map((r) => r.row),
    rows.map((r) => r.date),
    rows.map((r) => r.customerId),
    rows.map((r) => r.productId),
    rows.map((r) => r.quantity),
    rows.map((r) => r.unitPrice),
  ]);
}

const INSERT_FAILED_ROWS = `
  INSERT INTO import_failed_rows (org_id, import_id, row_no, reason)
  SELECT $1, $2::uuid, f.row_no, f.reason FROM unnest($3::int[], $4::text[]) AS f(row_no, reason)
  ON CONFLICT (org_id, import_id, row_no) DO NOTHING`;

export async function saveFailedRows(client: pg.Client, orgId: string, importId: string, rows: FailedRow[]): Promise<void> {
  if (rows.length === 0) return;
  await client.query(INSERT_FAILED_ROWS, [orgId, importId, rows.map((r) => r.row), rows.map((r) => r.reason)]);
}

const MARK_REFUSED = `UPDATE imports SET status = 'refused', refused_reason = $3 WHERE org_id = $1 AND import_id = $2::uuid`;

export async function markRefused(client: pg.Client, orgId: string, importId: string, reason: string): Promise<void> {
  await client.query(MARK_REFUSED, [orgId, importId, reason]);
}
