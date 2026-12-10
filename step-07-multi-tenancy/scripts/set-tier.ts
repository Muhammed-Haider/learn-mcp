import pg from "pg";
import { BINDING_PATTERN } from "./lib/tenant-databases.ts";

// npm run db:tenant -- <company-id> dedicated HYPERDRIVE_DEDICATED_1
// npm run db:tenant -- <company-id>            (shows the company's row)
// Puts a company on the dedicated tier, in the shared database's tenants
// table (MIGRATION_DATABASE_URL, as the owner). Only you can do this: the
// Worker's own role may never change a company's tier (migration 0007).
//
// Do it before the company has data: moving rows from the shared tables to
// a dedicated database isn't built (TENANCY.md), so this refuses a company
// that already has sales data in the shared tables.

const [orgId, tier, binding] = process.argv.slice(2);
const url = process.env.MIGRATION_DATABASE_URL;
if (!orgId || !url || (tier !== undefined && tier !== "dedicated") || (tier === "dedicated" && !BINDING_PATTERN.test(binding ?? ""))) {
  console.error("Usage: npm run db:tenant -- <company-id> [dedicated HYPERDRIVE_<NAME>]   (with MIGRATION_DATABASE_URL set in .env)");
  process.exit(1);
}

const client = new pg.Client({ connectionString: url });
client.on("error", (error) => console.error("Postgres connection error", error));
await client.connect();
try {
  if (tier === "dedicated") {
    const { rows } = await client.query<{ n: number }>(
      `SELECT (SELECT count(*) FROM customers WHERE org_id = $1) + (SELECT count(*) FROM orders WHERE org_id = $1)
            + (SELECT count(*) FROM products WHERE org_id = $1) + (SELECT count(*) FROM categories WHERE org_id = $1) AS n`,
      [orgId],
    );
    if (Number(rows[0]!.n) > 0) {
      throw new Error(`Company ${orgId} already has data in the shared tables. Moving it isn't built; see TENANCY.md.`);
    }
    await client.query(
      `INSERT INTO tenants (org_id, tier, db_binding) VALUES ($1, 'dedicated', $2)
       ON CONFLICT (org_id) DO UPDATE SET tier = 'dedicated', db_binding = $2`,
      [orgId, binding],
    );
  }
  const { rows } = await client.query("SELECT org_id, tier, db_binding FROM tenants WHERE org_id = $1", [orgId]);
  console.log(rows[0] ?? `Company ${orgId} has no row yet: it becomes shared on its first call.`);
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
} finally {
  await client.end();
}
