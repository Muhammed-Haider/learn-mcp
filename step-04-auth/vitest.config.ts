import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// The Better Auth tables, read here in Node and applied inside each test
// file's Worker by test/setup.ts, so every test file starts with a fresh,
// fully migrated local D1.
const migrations = await readD1Migrations("./migrations");

// Runs the tests inside the Workers runtime (workerd), using this step's
// wrangler.jsonc, so they exercise the same code that gets deployed.
export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          // Tests talk to https://example.com/mcp, so that is the server's
          // URL (and the token audience) here. Test-only secret, not a real one.
          BETTER_AUTH_URL: "https://example.com",
          BETTER_AUTH_SECRET: "test-only-secret-at-least-32-characters-long",
          TEST_MIGRATIONS: migrations,
        },
      },
    }),
  ],
  test: {
    setupFiles: ["./test/setup.ts"],
    // Better Auth makes the Worker bigger, so the first request in a test
    // file can take a few seconds while the runtime loads it.
    testTimeout: 15_000,
  },
});
