// Which databases hold tenant data, and how a script on your laptop reaches
// each one as its owner. Pure functions, with no Node-only imports, so the
// tests can check them inside the Workers runtime.
//
// The shared database is MIGRATION_DATABASE_URL. Each dedicated database is
// MIGRATION_DATABASE_URL_<binding>, named after its Hyperdrive binding in
// cloudflare.config.ts, for example MIGRATION_DATABASE_URL_HYPERDRIVE_DEDICATED_1.

export const BINDING_PATTERN = /^HYPERDRIVE_[A-Z0-9_]+$/;
const PREFIX = "MIGRATION_DATABASE_URL_";

export function ownerUrlVariable(binding: string): string {
  return `${PREFIX}${binding}`;
}

export interface TenantDatabase {
  name: string; // "shared" or the binding
  url: string;
}

// Every dedicated database: the ones the tenants table names (so a company
// can't be forgotten) plus any set up in .env but not yet given a company
// (so a new database is migrated before its company's first call). Throws if
// the tenants table names a database that .env has no URL for.
export function dedicatedDatabases(registered: string[], env: Record<string, string | undefined>): TenantDatabase[] {
  const configured = Object.keys(env)
    .filter((k) => k.startsWith(PREFIX) && env[k])
    .map((k) => k.slice(PREFIX.length))
    .filter((b) => BINDING_PATTERN.test(b));
  const bindings = [...new Set([...registered, ...configured])].sort();
  const missing = bindings.filter((b) => !env[ownerUrlVariable(b)]);
  if (missing.length > 0) {
    throw new Error(
      `The tenants table names ${missing.join(", ")}, but .env has no ${missing.map(ownerUrlVariable).join(", ")}. ` +
        "Add the owner connection string for each, so no tenant database is left behind.",
    );
  }
  return bindings.map((b) => ({ name: b, url: env[ownerUrlVariable(b)]! }));
}
