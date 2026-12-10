import pg from "pg";
import { copyDemoData } from "./lib/seed.ts";
import { ownerUrlVariable } from "./lib/tenant-databases.ts";

// npm run db:seed -- <your-company-id>
// Copies the demo sales data into your own company, so your signed-in
// account sees it in Claude. It goes where the company's data lives: the
// shared database (MIGRATION_DATABASE_URL in .env), or, for a dedicated
// company, its own database (MIGRATION_DATABASE_URL_<binding>).
//
// Your company ID is the Better Auth organization ID in this step's D1:
//   npx wrangler d1 execute learn-mcp-step-07-auth --local  --command "SELECT id, name FROM organization"
//   (use --remote instead of --local for the deployed server)

const orgId = process.argv[2];
const url = process.env.MIGRATION_DATABASE_URL;
if (!orgId || !url) {
  console.error("Usage: npm run db:seed -- <your-company-id>   (with MIGRATION_DATABASE_URL set in .env)");
  process.exit(1);
}

// Where does this company's data live? The tenants table in the shared
// database says; the owner can read every company's row.
async function targetUrl(sharedUrl: string, org: string): Promise<string> {
  const shared = new pg.Client({ connectionString: sharedUrl });
  await shared.connect();
  try {
    const { rows } = await shared.query<{ db_binding: string | null }>(
      "SELECT db_binding FROM tenants WHERE org_id = $1 AND tier = 'dedicated'",
      [org],
    );
    const binding = rows[0]?.db_binding;
    if (!binding) return sharedUrl;
    const dedicated = process.env[ownerUrlVariable(binding)];
    if (!dedicated) throw new Error(`Company ${org} is dedicated (${binding}); set ${ownerUrlVariable(binding)} in .env.`);
    return dedicated;
  } finally {
    await shared.end();
  }
}

let client: pg.Client | undefined;
try {
  const target = await targetUrl(url, orgId);
  console.log(`Seeding ${new URL(target).hostname}${new URL(target).pathname}`);
  client = new pg.Client({ connectionString: target });
  client.on("error", (error) => console.error("Postgres connection error", error));
  await client.connect();
  const orders = await copyDemoData(client, orgId);
  console.log(`Copied the demo data into company ${orgId}: it now has ${orders} orders.`);
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
} finally {
  await client?.end();
}
