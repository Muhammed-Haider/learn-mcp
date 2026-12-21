import pg from "pg";
import { copyDemoData } from "./lib/seed.ts";
import { companyDatabaseUrl } from "./lib/company-database.ts";

// npm run db:seed -- <your-company-id>
// Copies the demo sales data into your own company, so your signed-in
// account sees it in Claude. It goes where the company's data lives: the
// shared database (MIGRATION_DATABASE_URL in .env), or, for a dedicated
// company, its own database (MIGRATION_DATABASE_URL_<binding>).
//
// Your company ID is the Better Auth organization ID in this step's D1:
//   npx cf d1 raw --local (database learn-mcp-step-10-auth; see npx cf d1 raw --help) with "SELECT id, name FROM organization"
//   (use --remote instead of --local for the deployed server)

const orgId = process.argv[2];
const url = process.env.MIGRATION_DATABASE_URL;
if (!orgId || !url) {
  console.error("Usage: npm run db:seed -- <your-company-id>   (with MIGRATION_DATABASE_URL set in .env)");
  process.exit(1);
}

let client: pg.Client | undefined;
try {
  const target = await companyDatabaseUrl(url, orgId);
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
