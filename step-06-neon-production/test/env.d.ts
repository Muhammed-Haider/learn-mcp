import type { D1Migration } from "cloudflare:test";

// Bindings that exist only in tests (see vitest.config.ts).
declare global {
  namespace Cloudflare {
    interface Env {
      TEST_MIGRATIONS: D1Migration[];
      // The test branch as its owner (neondb_owner), for setup only.
      OWNER_DATABASE_URL: string;
    }
  }
}
