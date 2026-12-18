import type pg from "pg";
import { setTenant } from "../../src/db/client.ts";

// Copies the demo company's sales ('demo-stockroom', loaded by migration
// 0004) into another company, so a signed-in user of that company sees data.
// Pure SQL over a client the caller opened, with no Node-only imports, so the
// tests can run it inside the Workers runtime too.
//
// Row-level security (migration 0006) lets a transaction see one company at
// a time, so each table is copied in two moves inside ONE transaction: act as
// the demo company and read its rows, then act as the target company and
// write them. That works for any role, not only one that bypasses
// row-level security.

export const DEMO_ORG_ID = "demo-stockroom";

// The five tables in foreign-key order, each with the columns to copy: a row
// is copied only after the rows it points at exist. Each copy keeps the
// demo's IDs. That's safe because every key includes org_id: (your-org, 7)
// and (demo-stockroom, 7) are different rows.
const TABLES = [
  { table: "categories", columns: "category_id, name" },
  { table: "customers", columns: "customer_id, name, email, city" },
  { table: "products", columns: "product_id, category_id, name, list_price, description" },
  { table: "orders", columns: "order_id, order_no, customer_id, order_date" },
  { table: "order_items", columns: "order_id, product_id, quantity, unit_price" },
] as const;

export class SeedRefusedError extends Error {}

// Returns how many orders the company now has. Refuses a company that already
// has sales data, so running it twice (or on a real customer's company) never
// mixes demo rows into existing ones.
export async function copyDemoData(db: pg.Client, orgId: string): Promise<number> {
  if (orgId.trim() === "" || orgId === DEMO_ORG_ID) {
    throw new SeedRefusedError("Give the ID of your own company, not an empty one or the demo company.");
  }

  await db.query("BEGIN");
  try {
    await setTenant(db, orgId);
    const { rows } = await db.query<{ n: string }>(
      `SELECT (SELECT count(*) FROM categories WHERE org_id = $1)
            + (SELECT count(*) FROM customers  WHERE org_id = $1)
            + (SELECT count(*) FROM orders     WHERE org_id = $1) AS n`,
      [orgId],
    );
    if (Number(rows[0]?.n) > 0) {
      throw new SeedRefusedError(`Company ${orgId} already has sales data, so nothing was copied.`);
    }

    for (const { table, columns } of TABLES) {
      // The table and column names are the fixed list above, never input.
      await setTenant(db, DEMO_ORG_ID);
      // Postgres builds the JSON itself, so dates and prices travel as text
      // and come back unchanged (a JavaScript Date would shift a date by
      // your time zone).
      const demo = await db.query<{ rows: unknown }>(
        `SELECT coalesce(jsonb_agg(to_jsonb(t)), '[]') AS rows FROM ${table} t WHERE org_id = $1`,
        [DEMO_ORG_ID],
      );
      await setTenant(db, orgId);
      await db.query(
        `INSERT INTO ${table} (org_id, ${columns})
         SELECT $1, ${columns} FROM jsonb_populate_recordset(NULL::${table}, $2::jsonb)`,
        [orgId, JSON.stringify(demo.rows[0]!.rows)],
      );
    }

    const orders = await db.query<{ n: string }>("SELECT count(*) AS n FROM orders WHERE org_id = $1", [orgId]);
    await db.query("COMMIT");
    return Number(orders.rows[0]?.n);
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  }
}
