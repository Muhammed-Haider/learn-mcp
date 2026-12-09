import type pg from "pg";

// Copies the demo company's sales ('demo-stockroom', loaded by migration
// 0004) into another company, so a signed-in user of that company sees data.
// Pure SQL over a client the caller opened, with no Node-only imports, so the
// tests can run it inside the Workers runtime too (test/seed.test.ts).

export const DEMO_ORG_ID = "demo-stockroom";

// The five tables in foreign-key order: a row is copied only after the rows it
// points at exist. Each copy keeps the demo's IDs. That's safe because every
// key includes org_id: (your-org, 7) and (demo-stockroom, 7) are different rows.
const COPY_STATEMENTS = [
  `INSERT INTO categories (org_id, category_id, name)
     SELECT $1, category_id, name FROM categories WHERE org_id = $2`,
  `INSERT INTO customers (org_id, customer_id, name, email, city)
     SELECT $1, customer_id, name, email, city FROM customers WHERE org_id = $2`,
  `INSERT INTO products (org_id, product_id, category_id, name, list_price)
     SELECT $1, product_id, category_id, name, list_price FROM products WHERE org_id = $2`,
  `INSERT INTO orders (org_id, order_id, order_no, customer_id, order_date)
     SELECT $1, order_id, order_no, customer_id, order_date FROM orders WHERE org_id = $2`,
  `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
     SELECT $1, order_id, product_id, quantity, unit_price FROM order_items WHERE org_id = $2`,
];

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
    const { rows } = await db.query<{ n: string }>(
      `SELECT (SELECT count(*) FROM categories WHERE org_id = $1)
            + (SELECT count(*) FROM customers  WHERE org_id = $1)
            + (SELECT count(*) FROM orders     WHERE org_id = $1) AS n`,
      [orgId],
    );
    if (Number(rows[0]?.n) > 0) {
      throw new SeedRefusedError(`Company ${orgId} already has sales data, so nothing was copied.`);
    }
    for (const sql of COPY_STATEMENTS) await db.query(sql, [orgId, DEMO_ORG_ID]);
    const orders = await db.query<{ n: string }>("SELECT count(*) AS n FROM orders WHERE org_id = $1", [orgId]);
    await db.query("COMMIT");
    return Number(orders.rows[0]?.n);
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  }
}
