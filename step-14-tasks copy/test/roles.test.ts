import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { withDb } from "../src/db/client";

// The connector role (db/migrations/0005) is the Worker's only way into
// Neon. These prove it has the rights the tools need and nothing more, on a
// real Postgres, because a grant you only read about in SQL is easy to get
// wrong.

describe("the connector role stockroom_app", () => {
  it("can never skip row-level security, and isn't an administrator", async () => {
    const role = await withDb(env.OWNER_DATABASE_URL, async (db) => {
      const { rows } = await db.query(
        `SELECT rolbypassrls, rolsuper, rolcreaterole, rolcreatedb
           FROM pg_roles WHERE rolname = 'stockroom_app'`,
      );
      return rows[0];
    });
    // A role made in the Neon console would join neon_superuser and get
    // BYPASSRLS, which skips every policy. This fails if that ever happens.
    expect(role).toEqual({ rolbypassrls: false, rolsuper: false, rolcreaterole: false, rolcreatedb: false });
  });

  it("can read the business tables and the shared sample import", async () => {
    await withDb(env.HYPERDRIVE.connectionString, async (db) => {
      for (const table of ["categories", "customers", "products", "orders", "order_items", "staging.flat_sales"]) {
        await expect(db.query(`SELECT count(*) FROM ${table}`), table).resolves.toBeTruthy();
      }
    });
  });

  // Each one is something a buggy or tricked tool might try. Each runs on its
  // own connection, in parallel, because a failed statement ends nothing else.
  const refused: [string, string][] = [
    ["create a table", "CREATE TABLE sneaky (id int)"],
    ["change a table", "ALTER TABLE orders ADD COLUMN sneaky int"],
    ["drop a table", "DROP TABLE order_items"],
    ["change who started an import", "UPDATE imports SET started_by = 'x'"],
    ["empty a table with TRUNCATE, which row-level security doesn't cover", "TRUNCATE orders"],
    ["delete rows", "DELETE FROM orders"],
    ["update rows", "UPDATE products SET list_price = 0"],
    ["add a product", "INSERT INTO products (org_id, category_id, name, list_price) VALUES ('x', 1, 'x', 1)"],
    ["read the migration history", "SELECT * FROM schema_migrations"],
    ["read the other staging tables", "SELECT * FROM staging.sales_1nf"],
  ];

  it.each(refused)("can't %s", async (_what, sql) => {
    await expect(withDb(env.HYPERDRIVE.connectionString, (db) => db.query(sql))).rejects.toThrow(
      /permission denied|must be owner/,
    );
  });
});
