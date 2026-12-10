import type pg from "pg";

// The connector role made by migration 0005. The Worker logs in as this role
// (through Hyperdrive); only migrations and seed scripts use the owner.
export const APP_ROLE = "stockroom_app";

// Turns on LOGIN for the connector role with this password. Run by the owner
// (npm run db:app-password, and the test setup). ALTER ROLE can't take a $1
// parameter, so the password is quoted by pg's escapeLiteral, never pasted in.
export async function setAppPassword(owner: pg.Client, password: string): Promise<void> {
  if (password.length < 24) throw new Error("Use a password of at least 24 random characters.");
  await owner.query(`ALTER ROLE ${APP_ROLE} WITH LOGIN PASSWORD ${owner.escapeLiteral(password)}`);
}

// The owner's connection string with the connector role's name and password
// swapped in: same host, same database. Hyperdrive wants Neon's direct host,
// not the "-pooler" one, because Hyperdrive does the pooling itself.
export function appConnectionString(ownerUrl: string, password: string): string {
  const url = new URL(ownerUrl);
  url.username = APP_ROLE;
  url.password = password;
  url.hostname = url.hostname.replace("-pooler.", ".");
  return url.toString();
}
