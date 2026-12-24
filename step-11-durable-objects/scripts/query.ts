import { readFile } from "node:fs/promises";
import pg from "pg";

// npm run db:query -- db/queries/anomalies.sql
// Runs a .sql file one statement at a time against MIGRATION_DATABASE_URL
// (from .env) and prints each result as a table. An error is printed and the
// next statement still runs, so a file can show a statement failing on
// purpose. For exploring and teaching only: schema changes go in migrations.

const file = process.argv[2];
const url = process.env.MIGRATION_DATABASE_URL;
if (!file || !url) {
  console.error("Usage: npm run db:query -- <file.sql>   (with MIGRATION_DATABASE_URL set in .env)");
  process.exit(1);
}

// Drop -- comments, then split on a semicolon at the end of a line. Simple on
// purpose: it is meant for our own query files, not for any SQL.
const statements = (await readFile(file, "utf8"))
  .split(/\r?\n/)
  .filter((line) => !line.trimStart().startsWith("--"))
  .join("\n")
  .split(/;\s*(?:\n|$)/)
  .map((s) => s.trim())
  .filter((s) => s.length > 0);

const client = new pg.Client({ connectionString: url });
client.on("error", (error) => console.error("Postgres connection error", error));
await client.connect();
const { hostname } = new URL(url);
console.log(`Running ${statements.length} statements from ${file} on ${hostname}\n`);

try {
  for (const sql of statements) {
    console.log(`> ${sql.split("\n")[0]}${sql.includes("\n") ? " ..." : ""}`);
    try {
      const result = await client.query(sql);
      if (result.rows.length > 0) console.table(result.rows);
      else console.log(`  ${result.command} ${result.rowCount ?? ""}`.trimEnd());
    } catch (error) {
      console.log(`  ERROR: ${(error as Error).message}`);
    }
    console.log();
  }
} finally {
  await client.end();
}
