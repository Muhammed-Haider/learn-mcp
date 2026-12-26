import { execSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import pg from "pg";
import { appConnectionString, setAppPassword } from "../scripts/lib/app-role.ts";
import { runMigrations } from "../scripts/lib/run-migrations.ts";

// Runs in Node, from vitest.config.ts, before any test starts.
//
// The tests need a real Postgres: a mock would happily accept a misspelled
// column or a broken JOIN. They must not use your step-12 branch, or a
// test run could wipe your experiments or the data being graded. So every run
// gets its own throwaway Neon branch made from the empty main branch, migrated
// from scratch, and deleted when the run ends (test/global-setup.ts).
//
// neonctl must be installed and signed in (neonctl auth). The project is named
// on every call below, so the one saved in .neon (stockroom) isn't used here.
//
// Set TEST_DATABASE_URL to use a local Postgres instead; it is migrated but
// never deleted.

// The stockroom-tests Neon project, used only for these throwaway branches. The
// stockroom project has no room for them: the free plan allows 10 branches a
// project, and its steps use them all. Its main branch must stay empty.
const TEST_PROJECT_ID = "sparkling-grass-04246215";

function neonctl(args: string): string {
  // A string command runs through the shell, which finds neonctl.cmd on Windows.
  return execSync(`neonctl ${args} --project-id ${TEST_PROJECT_ID}`, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim();
}

// Two connection strings to the same test database: the owner's, for test
// setup (seeding, schema checks), and the connector role's, which the Worker
// under test reaches through its HYPERDRIVE binding, exactly as in production.
// The second pair is a separate database standing in for an enterprise
// company's dedicated one, so the tenant router is tested against two real
// databases. It sits on the same test branch (one more database, not one
// more Neon project), which is all the router can tell apart: a different
// connection string.
export interface TestDatabase {
  ownerUrl: string;
  appUrl: string;
  dedicatedOwnerUrl: string;
  dedicatedAppUrl: string;
}

const DEDICATED_DB = "stockroom_dedicated";

// The same server as `url`, but another database on it.
function onDatabase(url: string, database: string): string {
  const other = new URL(url);
  other.pathname = `/${database}`;
  return other.toString();
}

export async function prepareTestDatabase(): Promise<TestDatabase> {
  let url = process.env.TEST_DATABASE_URL;

  if (!url) {
    const name = `test-${Date.now()}`;
    neonctl(`branches create --name ${name} --parent main --output json`);
    // Remembered for global-setup.ts, which runs in this same Node process.
    process.env.NEON_TEST_BRANCH = name;
    // The last line is the URI; anything before it is a notice from neonctl.
    url = neonctl(`connection-string ${name}`).split(/\r?\n/).pop()!;
  }

  // Node's pg warns that sslmode=require will mean less checking in pg 9;
  // verify-full is what it already does, so say so explicitly here.
  const ownerUrl = url.replace("sslmode=require", "sslmode=verify-full");
  await runMigrations(ownerUrl, "db/migrations");

  // The dedicated database: made once, then given the same numbered
  // migrations as the shared one, exactly as npm run db:migrate:all does.
  const owner = new pg.Client({ connectionString: ownerUrl });
  await owner.connect();
  try {
    const { rowCount } = await owner.query("SELECT 1 FROM pg_database WHERE datname = $1", [DEDICATED_DB]);
    if (!rowCount) await owner.query(`CREATE DATABASE ${DEDICATED_DB}`);
  } finally {
    await owner.end();
  }
  const dedicatedOwnerUrl = onDatabase(ownerUrl, DEDICATED_DB);
  await runMigrations(dedicatedOwnerUrl, "db/migrations");

  // A fresh random password for the connector role on this run's branch.
  // Roles belong to the server, not one database, so it covers both.
  const password = randomBytes(24).toString("base64url");
  const roleOwner = new pg.Client({ connectionString: ownerUrl });
  await roleOwner.connect();
  try {
    await setAppPassword(roleOwner, password);
  } finally {
    await roleOwner.end();
  }
  const appUrl = appConnectionString(url, password);
  return {
    ownerUrl: url,
    appUrl,
    dedicatedOwnerUrl: onDatabase(url, DEDICATED_DB),
    dedicatedAppUrl: onDatabase(appUrl, DEDICATED_DB),
  };
}

export function deleteTestBranch(): void {
  const name = process.env.NEON_TEST_BRANCH;
  if (!name) return;
  try {
    try {
      neonctl(`branches delete ${name}`);
    } catch {
      // When Neon rejects an old sign-in, neonctl 9.15.3 refreshes it but then
      // loses the branch name ("Not enough non-option arguments"). The new
      // sign-in is saved by then, so a second try works.
      neonctl(`branches delete ${name}`);
    }
  } catch (error) {
    // Don't fail the run over cleanup, but say how to clean up by hand.
    console.error(`Could not delete Neon branch ${name}. Delete it with: neonctl branches delete ${name} --project-id ${TEST_PROJECT_ID}`, error);
  }
}
