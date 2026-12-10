import pg from "pg";
import { APP_ROLE, appConnectionString, setAppPassword } from "./lib/app-role.ts";

// npm run db:app-password
// Gives the connector role (stockroom_app, made by migration 0005) a password
// on the branch in MIGRATION_DATABASE_URL, using APP_DB_PASSWORD from .env.
// Then prints the connector's connection string, which you hand to Hyperdrive
// (production) or to CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE
// (npm run dev). It holds the password: keep it in your terminal and .env,
// never in chat, a committed file or a screenshot.

const ownerUrl = process.env.MIGRATION_DATABASE_URL;
const password = process.env.APP_DB_PASSWORD;
if (!ownerUrl || !password) {
  console.error("Set MIGRATION_DATABASE_URL and APP_DB_PASSWORD in .env (see .env.example).");
  process.exit(1);
}

const client = new pg.Client({ connectionString: ownerUrl });
client.on("error", (error) => console.error("Postgres connection error", error));
await client.connect();
try {
  await setAppPassword(client, password);

  // Shows who can skip row-level security on this branch. The connector must
  // never; the owner usually can on Neon (it joins neon_superuser), which is
  // why only your own scripts ever use it.
  const { rows } = await client.query<{ rolname: string; rolbypassrls: boolean }>(
    "SELECT rolname, rolbypassrls FROM pg_roles WHERE rolname IN ($1, current_user) ORDER BY rolname",
    [APP_ROLE],
  );
  for (const r of rows) console.log(`${r.rolname}: BYPASSRLS ${r.rolbypassrls ? "yes" : "no"}`);

  const { hostname } = new URL(ownerUrl);
  console.log(`\n${APP_ROLE} can now log in on ${hostname}. Its connection string:\n`);
  console.log(appConnectionString(ownerUrl, password));
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
} finally {
  await client.end();
}
