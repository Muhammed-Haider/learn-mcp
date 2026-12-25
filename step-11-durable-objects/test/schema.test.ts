import { env } from "cloudflare:workers";
import type pg from "pg";
import { describe, expect, it } from "vitest";
import { withDb } from "../src/db/client";
import { copyDemoData, DEMO_ORG_ID, SeedRefusedError } from "../scripts/lib/seed";

// The normalized schema on this run's throwaway Neon branch, after migrations
// 0001 to 0004. Tests that change data do it inside BEGIN ... ROLLBACK, so the
// demo company is the same for every test file.

async function count(db: pg.Client, sql: string, params: unknown[] = []): Promise<number> {
  const { rows } = await db.query<{ n: string }>(sql, params);
  return Number(rows[0]?.n);
}

// Runs `work` in a transaction that is always rolled back, and returns the
// error message Postgres raised (or null if nothing failed).
async function errorFrom(db: pg.Client, work: () => Promise<unknown>): Promise<string | null> {
  await db.query("BEGIN");
  try {
    await work();
    return null;
  } catch (error) {
    return (error as Error).message;
  } finally {
    await db.query("ROLLBACK");
  }
}

describe("the normalized demo data", () => {
  it("has every order and order line from the spreadsheet, with no lists left in a cell", async () => {
    await withDb(env.OWNER_DATABASE_URL, async (db) => {
      expect(await count(db, "SELECT count(*) AS n FROM orders WHERE org_id = $1", [DEMO_ORG_ID])).toBe(184);
      // 364 sheet rows, but 3 of them held 2, 3 and 2 products: 364 - 3 + 7 = 368.
      expect(await count(db, "SELECT count(*) AS n FROM order_items WHERE org_id = $1", [DEMO_ORG_ID])).toBe(368);
      expect(await count(db, "SELECT count(*) AS n FROM products WHERE name LIKE '%;%'")).toBe(0);
    });
  });

  it("keeps total revenue exactly the same as the 1NF sheet", async () => {
    await withDb(env.OWNER_DATABASE_URL, async (db) => {
      const { rows } = await db.query<{ flat: string; normalized: string }>(
        `SELECT (SELECT sum(quantity * unit_price) FROM staging.sales_1nf)::text AS flat,
                (SELECT sum(quantity * unit_price) FROM order_items WHERE org_id = $1)::text AS normalized`,
        [DEMO_ORG_ID],
      );
      expect(rows[0]?.normalized).toBe(rows[0]?.flat);
    });
  });

  it("stores each customer's city once, so Ayesha Traders has one city", async () => {
    await withDb(env.OWNER_DATABASE_URL, async (db) => {
      const { rows } = await db.query("SELECT city FROM customers WHERE org_id = $1 AND name = 'Ayesha Traders'", [DEMO_ORG_ID]);
      expect(rows).toEqual([{ city: "Islamabad" }]);
    });
  });

  it("keeps the price paid on old order lines when the list price is newer (the copy on purpose)", async () => {
    await withDb(env.OWNER_DATABASE_URL, async (db) => {
      const { rows } = await db.query<{ list_price: string; prices_paid: string[] }>(
        `SELECT p.list_price, array_agg(DISTINCT oi.unit_price::text ORDER BY oi.unit_price::text) AS prices_paid
           FROM products p JOIN order_items oi USING (org_id, product_id)
          WHERE p.org_id = $1 AND p.name = 'Wireless Mouse'
          GROUP BY p.list_price`,
        [DEMO_ORG_ID],
      );
      expect(rows).toEqual([{ list_price: "1980.00", prices_paid: ["1800.00", "1980.00"] }]);
    });
  });
});

describe("the database itself enforces the rules", () => {
  it("refuses an order that points at another company's customer", async () => {
    await withDb(env.OWNER_DATABASE_URL, async (db) => {
      const message = await errorFrom(db, () =>
        // Customer 1 exists, but only in the demo company: (other-co, 1) doesn't.
        db.query("INSERT INTO orders (org_id, order_no, customer_id, order_date) VALUES ('other-co', 'SO-9999', 1, '2026-12-01')"),
      );
      expect(message).toMatch(/violates foreign key constraint/);
    });
  });

  it("can now add a product nobody has bought yet (the insert anomaly is gone)", async () => {
    await withDb(env.OWNER_DATABASE_URL, async (db) => {
      const message = await errorFrom(db, () =>
        db.query(
          `INSERT INTO products (org_id, category_id, name, list_price)
           SELECT org_id, category_id, 'USB Hub 4-port', 3500 FROM categories WHERE org_id = $1 AND name = 'Accessories'`,
          [DEMO_ORG_ID],
        ),
      );
      expect(message).toBeNull();
    });
  });

  it.each([
    ["a zero quantity", "UPDATE order_items SET quantity = 0 WHERE org_id = 'demo-stockroom'", /check constraint/],
    ["a negative price", "UPDATE products SET list_price = -1 WHERE org_id = 'demo-stockroom'", /check constraint/],
    ["a malformed email", "UPDATE customers SET email = 'not-an-email' WHERE org_id = 'demo-stockroom'", /check constraint/],
    ["a second customer with the same email", "UPDATE customers SET email = 'bilal@bilalelec.pk' WHERE org_id = 'demo-stockroom'", /duplicate key/],
    ["a missing city", "UPDATE customers SET city = NULL WHERE org_id = 'demo-stockroom'", /not-null/],
  ])("refuses %s", async (_case, sql, expected) => {
    await withDb(env.OWNER_DATABASE_URL, async (db) => {
      expect(await errorFrom(db, () => db.query(sql))).toMatch(expected);
    });
  });
});

describe("copying the demo data into your company (npm run db:seed)", () => {
  it("copies everything once, and refuses to copy into a company that already has data", async () => {
    const orgId = `test-org-${crypto.randomUUID()}`;
    await withDb(env.OWNER_DATABASE_URL, async (db) => {
      expect(await copyDemoData(db, orgId)).toBe(184);
      expect(await count(db, "SELECT count(*) AS n FROM order_items WHERE org_id = $1", [orgId])).toBe(368);
      await expect(copyDemoData(db, orgId)).rejects.toBeInstanceOf(SeedRefusedError);
      expect(await count(db, "SELECT count(*) AS n FROM order_items WHERE org_id = $1", [orgId])).toBe(368);
    });
    // Two full copies plus counts are many round trips to Neon, which can take
    // more than the default 15 seconds from a slow connection.
  }, 180_000);

  it("refuses the demo company itself and an empty ID", async () => {
    await withDb(env.OWNER_DATABASE_URL, async (db) => {
      await expect(copyDemoData(db, DEMO_ORG_ID)).rejects.toBeInstanceOf(SeedRefusedError);
      await expect(copyDemoData(db, " ")).rejects.toBeInstanceOf(SeedRefusedError);
    });
  });
});
