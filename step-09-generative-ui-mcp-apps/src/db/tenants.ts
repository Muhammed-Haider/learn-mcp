import type { Tier } from "../tenant/context";
import { forTenant } from "./client";

// The tenant router (book lesson 19.7): where a company's business data
// lives. Every company starts on the shared tier, in the shared tables under
// row-level security. A dedicated company has its own Neon database, reached
// through its own Hyperdrive binding. The choice is read from the tenants
// table (db/migrations/0007) in the shared database, once per request.

export interface Tenancy {
  tier: Tier;
  // The Hyperdrive binding that reaches the company's data: "HYPERDRIVE" for
  // the shared database, the company's own binding when dedicated.
  binding: string;
}

const SHARED_BINDING = "HYPERDRIVE";

// Reads the company's row, registering the company on the shared tier first
// if this is its very first call. Row-level security lets the connector add
// a row only for the company set for this transaction, and only as shared,
// so a request can never make itself dedicated. One connection, one
// transaction: this runs on every request, and from a laptop each extra
// connection to Neon costs a second or two.
export async function readTenancy(sharedConnectionString: string, orgId: string): Promise<Tenancy> {
  const row = await forTenant(sharedConnectionString, orgId)(
    async (client) => {
      // Writes nothing when the row is already there (the usual case).
      await client.query(`INSERT INTO tenants (org_id) VALUES ($1) ON CONFLICT (org_id) DO NOTHING`, [orgId]);
      const { rows } = await client.query<{ tier: Tier; db_binding: string | null }>(
        `SELECT tier, db_binding FROM tenants WHERE org_id = $1`,
        [orgId],
      );
      return rows[0];
    },
    { write: true },
  );
  if (!row) throw new Error("The company's tenants row is missing after registering it");
  return row.tier === "dedicated" && row.db_binding
    ? { tier: "dedicated", binding: row.db_binding }
    : { tier: "shared", binding: SHARED_BINDING };
}

// The connection string behind a binding, or null when cloudflare.config.ts has no
// such Hyperdrive binding (a dedicated company whose database isn't wired up
// yet). The caller refuses the request then, rather than fall back to the
// shared database, where the company's data must never be written.
export function connectionStringFor(env: Env, binding: string): string | null {
  const candidate = (env as unknown as Record<string, unknown>)[binding];
  if (typeof candidate !== "object" || candidate === null) return null;
  const connectionString = (candidate as { connectionString?: unknown }).connectionString;
  return typeof connectionString === "string" && connectionString !== "" ? connectionString : null;
}
