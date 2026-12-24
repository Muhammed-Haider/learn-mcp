import { runMigrations } from "./lib/run-migrations.ts";

// npm run db:migrate
// Applies db/migrations/*.sql to the database in MIGRATION_DATABASE_URL, read
// from the git-ignored .env file: the stockroom step-11 branch (there is no
// step-11-dev branch in that project, because of the free plan's branch limit).

const url = process.env.MIGRATION_DATABASE_URL;
if (!url) {
  console.error("Set MIGRATION_DATABASE_URL in .env (see .env.example) to the branch you want to migrate.");
  process.exit(1);
}

// Says which branch is being changed without printing the password.
const { hostname, pathname } = new URL(url);
console.log(`Migrating ${hostname}${pathname}`);

const applied = await runMigrations(url, "db/migrations");
console.log(applied.length > 0 ? `Applied: ${applied.join(", ")}` : "Already up to date.");
