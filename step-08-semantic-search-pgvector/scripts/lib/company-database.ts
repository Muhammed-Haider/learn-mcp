import pg from "pg";
import { ownerUrlVariable } from "./tenant-databases.ts";

// Where does a company's data live? The tenants table in the shared database
// says: the shared database itself, or, for a dedicated company, its own
// database (MIGRATION_DATABASE_URL_<binding> in .env). The owner can read
// every company's row. Used by npm run db:seed and npm run embed, so both
// write to the same database the Worker's tenant router reads from.
export async function companyDatabaseUrl(sharedUrl: string, orgId: string): Promise<string> {
  const shared = new pg.Client({ connectionString: sharedUrl });
  await shared.connect();
  try {
    const { rows } = await shared.query<{ db_binding: string | null }>(
      "SELECT db_binding FROM tenants WHERE org_id = $1 AND tier = 'dedicated'",
      [orgId],
    );
    const binding = rows[0]?.db_binding;
    if (!binding) return sharedUrl;
    const dedicated = process.env[ownerUrlVariable(binding)];
    if (!dedicated) throw new Error(`Company ${orgId} is dedicated (${binding}); set ${ownerUrlVariable(binding)} in .env.`);
    return dedicated;
  } finally {
    await shared.end();
  }
}
