import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";
import { type AppliedMigration, type MigrationFile, planMigrations } from "./migration-plan.ts";

// Runs in Node (npm run db:migrate, and the test setup), never in the Worker:
// the deployed server has no business changing its own schema.

interface LoadedMigration extends MigrationFile {
  sql: string;
}

async function loadFiles(dir: string): Promise<LoadedMigration[]> {
  const names = (await readdir(dir)).filter((n) => n.endsWith(".sql"));
  return Promise.all(
    names.map(async (name) => {
      const sql = await readFile(join(dir, name), "utf8");
      // Line endings are normalised first, so the same file checked out on
      // Windows (CRLF) and Linux (LF) has the same checksum.
      const checksum = createHash("sha256").update(sql.replace(/\r\n/g, "\n")).digest("hex");
      return { name, sql, checksum };
    }),
  );
}

// Applies every pending migration in order, each in its own transaction with
// its schema_migrations row, so a file either fully runs and is recorded or
// leaves no trace. Returns the names it applied.
export async function runMigrations(connectionString: string, dir: string): Promise<string[]> {
  const client = new pg.Client({ connectionString });
  client.on("error", (error) => console.error("Postgres connection error", error));
  await client.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        name       text PRIMARY KEY,
        checksum   text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      )`);
    const { rows: applied } = await client.query<AppliedMigration>("SELECT name, checksum FROM schema_migrations");
    const files = await loadFiles(dir);
    const pending = planMigrations(files, applied);
    const sqlByName = new Map(files.map((f) => [f.name, f.sql]));

    for (const file of pending) {
      await client.query("BEGIN");
      try {
        await client.query(sqlByName.get(file.name)!);
        await client.query("INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)", [file.name, file.checksum]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw new Error(`Migration ${file.name} failed and was rolled back`, { cause: error });
      }
    }
    return pending.map((f) => f.name);
  } finally {
    await client.end();
  }
}
