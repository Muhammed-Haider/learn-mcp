import type pg from "pg";

// The imports table (migration 0013). As everywhere, the statements are fixed
// text, $1 is the company from the verified token, and row-level security
// filters by company as well.

export type ImportRecord = {
  import_id: string;
  started_by: string;
  status: "sending" | "queued";
  total_rows: number;
};

// Writes nothing if this company already has a live import of the same file.
// The WHERE repeats the partial index's own, which is how Postgres knows
// which index is meant.
const INSERT_IMPORT = `
  INSERT INTO imports (org_id, started_by, file_hash, total_rows)
  VALUES ($1, $2, $3, $4)
  ON CONFLICT (org_id, file_hash) WHERE status IN ('sending', 'queued') DO NOTHING
  RETURNING import_id::text AS import_id, started_by, status, total_rows`;

// FOR UPDATE: a second call with the same file waits here until the first has
// decided, so two calls can't both replace the same import.
const FIND_LIVE_IMPORT = `
  SELECT import_id::text AS import_id, started_by, status, total_rows
    FROM imports
   WHERE org_id = $1 AND file_hash = $2 AND status IN ('sending', 'queued')
     FOR UPDATE`;

const COUNT_FAILED = `SELECT count(*)::int AS failed FROM import_failed_rows WHERE org_id = $1 AND import_id = $2::uuid`;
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
    const { failed } = (await client.query<{ failed: number }>(COUNT_FAILED, [orgId, live.import_id])).rows[0]!;
    if (failed < live.total_rows) return { record: live, isNew: false };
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
