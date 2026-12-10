import pg from "pg";
import { dedicatedDatabases } from "./lib/tenant-databases.ts";
import { runMigrations } from "./lib/run-migrations.ts";

// npm run db:migrate:all
// Applies db/migrations/*.sql to EVERY tenant database: the shared one
// (MIGRATION_DATABASE_URL) first, because it holds the tenants table, then
// each dedicated one (MIGRATION_DATABASE_URL_<binding>, see .env.example).
// Every database gets the same numbered files, so the tools work the same
// whichever one a company is on. Stops at the first failure: each file runs
// in its own transaction, so the failed database is left at its last good
// file and the ones after it untouched. Fix it and run again; databases
// already up to date are skipped.

const sharedUrl = process.env.MIGRATION_DATABASE_URL;
if (!sharedUrl) {
  console.error("Set MIGRATION_DATABASE_URL in .env (see .env.example) to the shared database's branch.");
  process.exit(1);
}

async function migrate(name: string, url: string): Promise<void> {
  const { hostname, pathname } = new URL(url);
  console.log(`${name}: migrating ${hostname}${pathname}`);
  const applied = await runMigrations(url, "db/migrations");
  console.log(`${name}: ${applied.length > 0 ? `applied ${applied.join(", ")}` : "already up to date"}`);
}

try {
  await migrate("shared", sharedUrl);

  // The owner skips row-level security on Neon, so it sees every company's row.
  const client = new pg.Client({ connectionString: sharedUrl });
  client.on("error", (error) => console.error("Postgres connection error", error));
  await client.connect();
  let registered: string[];
  try {
    const { rows } = await client.query<{ db_binding: string }>(
      "SELECT DISTINCT db_binding FROM tenants WHERE tier = 'dedicated' ORDER BY db_binding",
    );
    registered = rows.map((r) => r.db_binding);
  } finally {
    await client.end();
  }

  for (const db of dedicatedDatabases(registered, process.env)) await migrate(db.name, db.url);
  console.log("Every tenant database is up to date.");
} catch (error) {
  console.error((error as Error).message);
  if ((error as Error).cause) console.error((error as Error).cause);
  process.exitCode = 1;
}
