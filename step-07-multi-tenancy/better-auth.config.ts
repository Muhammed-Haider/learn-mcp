// Used ONLY by the Better Auth CLI (npx auth generate) to read our plugins and
// write the matching SQL schema. The Worker never imports this file. The CLI
// runs in Node, outside the Workers runtime, so instead of D1 it gets an empty
// in-memory SQLite database, and it never sees the real secret.
import { DatabaseSync } from "node:sqlite";
import { createAuth } from "./src/auth/config";

export const auth = createAuth(
  {
    AUTH_DB: undefined as unknown as D1Database, // not used: the CLI uses the database below
    BETTER_AUTH_URL: "http://localhost:8787",
    BETTER_AUTH_SECRET: "cli-only-placeholder-secret-not-used-at-runtime",
  },
  new DatabaseSync(":memory:"),
);
