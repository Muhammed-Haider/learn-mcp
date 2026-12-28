import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";

// npm run test:local                          every test
// npm run test:local -- test/roles.test.ts    one file
//
// Runs the tests against a throwaway Postgres in Docker on this computer
// instead of a Neon branch, because every trip to Neon is slow from far away.
// `npm test` still uses Neon, the database the deployed server uses: run it
// once before you commit a finished step.

// The same Postgres and pgvector versions as our Neon branches (18 and 0.8.7).
// To check Neon's: SELECT version(), extversion FROM pg_extension WHERE extname = 'vector'.
const IMAGE = "pgvector/pgvector:0.8.7-pg18";
const name = `learn-mcp-step-14-test-${Date.now()}`;
const root = join(import.meta.dirname, "..");
// New for every run, and only this computer can reach the port (127.0.0.1).
const adminPassword = randomBytes(24).toString("base64url");
const ownerPassword = randomBytes(24).toString("base64url");

// Ctrl+C reaches Vitest and Docker too, because they share this terminal. A
// handler here stops Node from quitting at once, so `finally` can clean up.
let stopping = false;
let vitest: ChildProcess | undefined;
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(signal, () => {
    stopping = true;
    if (signal !== "SIGINT") vitest?.kill();
  });
}

function docker(args: string[], env: Record<string, string> = {}): string {
  const result = spawnSync("docker", args, { encoding: "utf8", env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "inherit"] });
  if (result.status !== 0) throw new Error(`docker ${args[0]} failed (see above).`);
  return result.stdout.trim();
}

// The first start of the image takes a few seconds, and its port answers
// before Postgres does, so try until a query works.
async function connectWhenReady(connectionString: string): Promise<pg.Client> {
  const deadline = Date.now() + 60_000;
  while (!stopping) {
    const client = new pg.Client({ connectionString, connectionTimeoutMillis: 2_000 });
    client.on("error", () => {}); // a dropped connection while it starts is expected
    try {
      await client.connect();
      return client;
    } catch (error) {
      await client.end().catch(() => {});
      if (Date.now() > deadline) throw new Error("Postgres did not start within 60 seconds.", { cause: error });
      await sleep(500);
    }
  }
  throw new Error("Stopped.");
}

// Makes the owner the way Neon does: not a superuser, but allowed to make
// roles and databases and to skip row-level security. As the superuser, the
// tests that check what the owner may NOT do would fail.
async function createOwner(adminUrl: (database: string) => string): Promise<void> {
  // Neon lets the owner install pgvector; this image lets only the superuser.
  // Every new database is a copy of template1, so installing it there covers
  // both databases the tests use, and migration 0009 finds it in place.
  const template = await connectWhenReady(adminUrl("template1"));
  try {
    await template.query("CREATE EXTENSION vector");
  } finally {
    await template.end();
  }

  const admin = await connectWhenReady(adminUrl("postgres"));
  try {
    await admin.query(`CREATE ROLE neondb_owner LOGIN CREATEDB CREATEROLE BYPASSRLS PASSWORD ${admin.escapeLiteral(ownerPassword)}`);
    await admin.query("CREATE DATABASE neondb OWNER neondb_owner");
  } finally {
    await admin.end();
  }
}

function runVitest(databaseUrl: string): Promise<number> {
  return new Promise((resolve, reject) => {
    // Node runs Vitest's own file, so no shell is needed on Windows. The
    // address is set for this one process only: nothing is written to .env.
    vitest = spawn(process.execPath, [join(root, "node_modules/vitest/vitest.mjs"), "run", ...process.argv.slice(2)], {
      cwd: root,
      stdio: "inherit",
      env: { ...process.env, TEST_DATABASE_URL: databaseUrl },
    });
    vitest.on("error", reject);
    vitest.on("exit", (code) => resolve(code ?? 1));
  });
}

if (spawnSync("docker", ["info"], { stdio: "ignore" }).status !== 0) {
  console.error("Docker isn't running. Open Docker Desktop, wait until it says it is running, then try again.");
  process.exit(1);
}

// `npm test` does this through "pretest". Without it the widget imports fail.
if (spawnSync(process.execPath, ["scripts/build-widgets.ts"], { cwd: root, stdio: "inherit" }).status !== 0) process.exit(1);

try {
  console.log(`Starting ${IMAGE} as ${name} (the first run downloads about 160 MB)`);
  // Docker picks a free port. The password goes in through the environment,
  // so it isn't in the command line that other programs can list.
  docker(["run", "--detach", "--rm", "--name", name, "--publish", "127.0.0.1::5432", "--env", "POSTGRES_PASSWORD", IMAGE], {
    POSTGRES_PASSWORD: adminPassword,
  });
  const address = docker(["port", name, "5432/tcp"]).split(/\r?\n/)[0];
  await createOwner((database) => `postgresql://postgres:${adminPassword}@${address}/${database}`);
  if (!stopping) process.exitCode = await runVitest(`postgresql://neondb_owner:${ownerPassword}@${address}/neondb`);
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
} finally {
  // Only the container this run made, by its own name, with its data. If it
  // never started there is nothing to remove, so an error here is ignored.
  spawnSync("docker", ["rm", "--force", "--volumes", name], { stdio: "ignore" });
}
if (stopping) process.exitCode ||= 130;
