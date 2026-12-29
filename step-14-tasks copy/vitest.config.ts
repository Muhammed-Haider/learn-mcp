import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { prepareTestDatabase } from "./test/neon-test-branch.ts";

// The Better Auth tables, read here in Node and applied inside each test
// file's Worker by test/setup.ts, so every test file starts with a fresh,
// fully migrated local D1.
const migrations = await readD1Migrations("./migrations");

// A throwaway Neon branch for this run, with db/migrations applied and the
// connector role given a random password (see test/neon-test-branch.ts).
// Deleted again by test/global-setup.ts.
const database = await prepareTestDatabase();

// The Worker's HYPERDRIVE binding, pointed at the test branch as the
// connector role, so tools run with the same rights as in production. Set
// here, it wins over the step-14 string in .env that `npm run dev` uses.
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = database.appUrl;
// The enterprise tier's binding, pointed at the test run's second database.
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_DEDICATED_1 = database.dedicatedAppUrl;

// Runs the tests inside the Workers runtime (workerd), using this step's
// cloudflare.config.ts (config: true), so they exercise the same code that
// gets deployed.
export default defineConfig({
  // The same single copy of Zod as vite.config.ts (see the comment there).
  resolve: {
    alias: [{ find: /^zod\/v4$/, replacement: "zod" }],
  },
  plugins: [
    cloudflareTest({
      config: true,
      // Never reach Cloudflare from a test: the AI binding stays local (and
      // unused, because EMBEDDINGS is "test"), so tests and CI need no
      // network and no Cloudflare login.
      remoteBindings: false,
      miniflare: {
        bindings: {
          // Tests talk to https://example.com/mcp, so that is the server's
          // URL (and the token audience) here. Test-only secret, not a real one.
          BETTER_AUTH_URL: "https://example.com",
          BETTER_AUTH_SECRET: "test-only-secret-at-least-32-characters-long",
          TEST_MIGRATIONS: migrations,
          // The deterministic test embedder instead of Workers AI.
          EMBEDDINGS: "test",
          // The demo company's 184 orders then fill several pages of a report.
          REPORT_PAGE_SIZE: "50",
          // The owner, only for test setup and schema checks. The Worker
          // itself never gets an owner connection string.
          OWNER_DATABASE_URL: database.ownerUrl,
          OWNER_DEDICATED_DATABASE_URL: database.dedicatedOwnerUrl,
        },
      },
    }),
  ],
  test: {
    setupFiles: ["./test/setup.ts"],
    globalSetup: ["./test/global-setup.ts"],
    // Better Auth makes the Worker bigger, so the first request in a test
    // file can take a few seconds while the runtime loads it.
    // Neon may also need a moment to wake the test branch's compute.
    // Every tool call now also reads the company's tenants row (step 07), one
    // more Neon connection, and a test that makes several calls from a laptop
    // far from Neon can pass 15 seconds. A wrong answer still fails at once.
    // Measured on 2026-12-25 from Pakistan through a VPN: opening one Neon
    // connection took about 2 seconds, and 7 to 9 in a slow spell. A tool call
    // opens two, so the longest test (nine calls) needs about 90 seconds on a
    // good day, and passed 180 in a slow spell with nothing wrong.
    testTimeout: 300_000,
    // A beforeAll that signs users up and seeds the demo data makes many
    // round trips to Neon, and the first one may wait for the test branch's
    // compute to wake, so it gets more than the 10 second default.
    hookTimeout: 180_000,
    // Every test file talks to the same small Neon compute (0.25 CU) at once.
    // With 19 files in parallel, a busy compute can push one query past the
    // tools' 5-second statement limit, which then fails a test that is fine.
    // Two files at a time keeps the load down, on Neon and on a slow
    // connection: with three or four, orders made at the same moment waited
    // for each other past those 5 seconds.
    maxWorkers: 2,
  },
});
