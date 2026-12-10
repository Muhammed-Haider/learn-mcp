import { execSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import pg from "pg";
import { appConnectionString, setAppPassword } from "../scripts/lib/app-role.ts";
import { runMigrations } from "../scripts/lib/run-migrations.ts";

// Runs in Node, from vitest.config.ts, before any test starts.
//
// The tests need a real Postgres: a mock would happily accept a misspelled
// column or a broken JOIN. They must not use your dev or step-06 branch, or a
// test run could wipe your experiments or the data being graded. So every run
// gets its own throwaway Neon branch made from the empty main branch, migrated
// from scratch, and deleted when the run ends (test/global-setup.ts).
//
// neonctl must be installed and signed in (neonctl auth), and run from this
// folder, where `neonctl set-context` saved the project in .neon.
//
// Set TEST_DATABASE_URL to use a local Postgres instead; it is migrated but
// never deleted.

function neonctl(args: string): string {
  // A string command runs through the shell, which finds neonctl.cmd on Windows.
  return execSync(`neonctl ${args}`, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim();
}

// Two connection strings to the same test database: the owner's, for test
// setup (seeding, schema checks), and the connector role's, which the Worker
// under test reaches through its HYPERDRIVE binding, exactly as in production.
export interface TestDatabase {
  ownerUrl: string;
  appUrl: string;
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

  // A fresh random password for the connector role on this run's branch.
  const password = randomBytes(24).toString("base64url");
  const owner = new pg.Client({ connectionString: ownerUrl });
  await owner.connect();
  try {
    await setAppPassword(owner, password);
  } finally {
    await owner.end();
  }
  return { ownerUrl: url, appUrl: appConnectionString(url, password) };
}

export function deleteTestBranch(): void {
  const name = process.env.NEON_TEST_BRANCH;
  if (!name) return;
  try {
    neonctl(`branches delete ${name}`);
  } catch (error) {
    // Don't fail the run over cleanup, but say how to clean up by hand.
    console.error(`Could not delete Neon branch ${name}. Delete it with: neonctl branches delete ${name}`, error);
  }
}
