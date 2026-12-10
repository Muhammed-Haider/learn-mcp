import pg from "pg";
import { copyDemoData } from "./lib/seed.ts";

// npm run db:seed -- <your-company-id>
// Copies the demo sales data into your own company on the branch in
// MIGRATION_DATABASE_URL (.env), so your signed-in account sees it in Claude.
//
// Your company ID is the Better Auth organization ID in this step's D1:
//   npx wrangler d1 execute learn-mcp-step-06-auth --local  --command "SELECT id, name FROM organization"
//   (use --remote instead of --local for the deployed server)

const orgId = process.argv[2];
const url = process.env.MIGRATION_DATABASE_URL;
if (!orgId || !url) {
  console.error("Usage: npm run db:seed -- <your-company-id>   (with MIGRATION_DATABASE_URL set in .env)");
  process.exit(1);
}

const client = new pg.Client({ connectionString: url });
client.on("error", (error) => console.error("Postgres connection error", error));
await client.connect();
try {
  const orders = await copyDemoData(client, orgId);
  console.log(`Copied the demo data into company ${orgId}: it now has ${orders} orders.`);
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
} finally {
  await client.end();
}
