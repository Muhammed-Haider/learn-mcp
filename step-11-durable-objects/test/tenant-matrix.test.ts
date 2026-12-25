import { env } from "cloudflare:workers";
import type pg from "pg";
import { beforeAll, describe, expect, it } from "vitest";
import { forTenant, setTenant, withDb } from "../src/db/client";
import { copyDemoData } from "../scripts/lib/seed";

// The data matrix (book lesson 19.12): act as one company against every
// business table, through the connector role, and try to read and write
// another company's rows. Then plant two bugs and prove the matrix catches
// them, and a third that it can't (see test/query-check.test.ts for the check
// that does). Company A and B both get a copy of the demo data, so every
// table has rows on both sides; EMPTY has none.

const A = "matrix-a";
const B = "matrix-b";
const EMPTY = "matrix-empty";
const TABLES = ["categories", "customers", "products", "orders", "order_items"] as const;

// IDs of B's rows that A will try to write next to, read by the owner
// beforehand (as A, row-level security hides them).
let bCustomer: string;
let bOrderWithoutProduct: { order_id: string; product_id: string };

beforeAll(async () => {
  await withDb(env.OWNER_DATABASE_URL, async (db) => {
    await copyDemoData(db, A);
    await copyDemoData(db, B);
    // The owner bypasses row-level security on Neon, so it can see B here.
    bCustomer = (await db.query<{ id: string }>("SELECT customer_id::text AS id FROM customers WHERE org_id = $1 LIMIT 1", [B])).rows[0]!.id;
    bOrderWithoutProduct = (
      await db.query<{ order_id: string; product_id: string }>(
        `SELECT o.order_id::text, p.product_id::text
           FROM orders o CROSS JOIN products p
          WHERE o.org_id = $1 AND p.org_id = $1
            AND NOT EXISTS (SELECT 1 FROM order_items oi
                             WHERE oi.org_id = $1 AND oi.order_id = o.order_id AND oi.product_id = p.product_id)
          LIMIT 1`,
        [B],
      )
    ).rows[0]!;
  });
}, 180_000);

// Runs every check as `me` on a client already inside a transaction (with
// the company set, or deliberately not), and returns what went wrong. Each
// write is tried inside a savepoint, so a refused write doesn't end the
// transaction and a successful one (a leak) is undone at once.
async function matrix(db: pg.Client, me: string, other: string): Promise<string[]> {
  const problems: string[] = [];
  for (const table of TABLES) {
    const count = async (where: string, value: string) =>
      Number((await db.query<{ n: string }>(`SELECT count(*) AS n FROM ${table} WHERE ${where}`, [value])).rows[0]!.n);
    if ((await count("org_id = $1", other)) > 0) problems.push(`reads ${other}'s ${table}`);
    if ((await count("org_id <> $1", me)) > 0) problems.push(`reads rows of ${table} that aren't ${me}'s`);
    if ((await count("org_id = $1", me)) === 0) problems.push(`can't see its own ${table}`);
  }

  const tryWrite = async (what: string, sql: string, params: unknown[]) => {
    await db.query("SAVEPOINT attempt");
    try {
      await db.query(sql, params);
      problems.push(what);
    } catch {
      // Refused, as it should be.
    } finally {
      await db.query("ROLLBACK TO SAVEPOINT attempt");
    }
  };
  await tryWrite(`writes an order into ${other}`, "INSERT INTO orders (org_id, order_no, customer_id, order_date) VALUES ($1, 'SO-9990', $2, '2026-01-01')", [
    other,
    bCustomer,
  ]);
  await tryWrite(
    `writes an order line into ${other}`,
    "INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, $2, $3, 1, 1)",
    [other, bOrderWithoutProduct.order_id, bOrderWithoutProduct.product_id],
  );
  return problems;
}

// The real path: the connector role through the HYPERDRIVE binding, in a
// transaction with the company set exactly as forTenant sets it.
async function matrixAsConnector(me: string, other: string): Promise<string[]> {
  return withDb(env.HYPERDRIVE.connectionString, async (db) => {
    await db.query("BEGIN");
    try {
      await setTenant(db, me);
      return await matrix(db, me, other);
    } finally {
      await db.query("ROLLBACK");
    }
  });
}

// Plants a bug in the database for ONE transaction only, then runs the matrix
// as the connector role in that same transaction and rolls it all back, so
// the bug never exists for the other tests running at the same time. The
// owner becomes the connector with SET ROLE, which needs a membership that is
// also rolled back.
async function matrixWithPlantedBug(bug: string, setCompany: boolean): Promise<string[]> {
  return withDb(env.OWNER_DATABASE_URL, async (db) => {
    await db.query("BEGIN");
    try {
      if (bug) await db.query(bug);
      await db.query("GRANT stockroom_app TO CURRENT_USER WITH SET TRUE");
      await db.query("SET LOCAL ROLE stockroom_app");
      if (setCompany) await setTenant(db, A);
      return await matrix(db, A, B);
    } finally {
      await db.query("ROLLBACK");
    }
  });
}

describe("the data matrix", () => {
  it("finds nothing wrong: each company sees all of its own rows and none of the other's, and can't write into it", async () => {
    const [asA, asB] = await Promise.all([matrixAsConnector(A, B), matrixAsConnector(B, A)]);
    expect(asA).toEqual([]);
    expect(asB).toEqual([]);
  }, 180_000);

  it("shows a company with no data nothing at all", async () => {
    const problems = await matrixAsConnector(EMPTY, A);
    // The only complaints are that it has no rows of its own, which is true.
    expect(problems.every((p) => p.startsWith("can't see its own"))).toBe(true);
    expect(problems).toHaveLength(TABLES.length);
  }, 180_000);

  it("sees no rows at all when no company is set (it fails closed)", async () => {
    const counts = await withDb(env.HYPERDRIVE.connectionString, async (db) => {
      const result: Record<string, number> = {};
      for (const table of TABLES) {
        result[table] = Number((await db.query<{ n: string }>(`SELECT count(*) AS n FROM ${table}`)).rows[0]!.n);
      }
      return result;
    });
    expect(counts).toEqual({ categories: 0, customers: 0, products: 0, orders: 0, order_items: 0 });
  });
});

describe("planted bugs the matrix must catch", () => {
  it("catches the control run passing: the planting itself changes nothing", async () => {
    expect(await matrixWithPlantedBug("", true)).toEqual([]);
  }, 180_000);

  it("bug 1, a policy whose WITH CHECK is true: A can write an order into B", async () => {
    const problems = await matrixWithPlantedBug("ALTER POLICY tenant_isolation ON orders WITH CHECK (true)", true);
    expect(problems).toContain(`writes an order into ${B}`);
  }, 180_000);

  it("bug 2, a query run outside forTenant: the company is never set, so the tool sees nothing of its own", async () => {
    const problems = await matrixWithPlantedBug("", false);
    for (const table of TABLES) expect(problems).toContain(`can't see its own ${table}`);
  }, 180_000);

  it("bug 3, a tool query with no org_id filter: the matrix can't see it, because row-level security still hides B", async () => {
    const unfiltered = "SELECT count(*)::int AS n FROM orders"; // the planted bug: no WHERE org_id = $1
    // Through forTenant, as A, the bug is invisible: only A's orders count.
    const throughTool = await forTenant(env.HYPERDRIVE.connectionString, A)(async (db) => (await db.query<{ n: number }>(unfiltered)).rows[0]!.n);
    const aOnly = await forTenant(env.HYPERDRIVE.connectionString, A)(
      async (db) => (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [A])).rows[0]!.n,
    );
    expect(throughTool).toBe(aOnly);
    // But it IS a bug: run by a role that skips row-level security (Neon's
    // owner), the same query counts every company's orders.
    const asOwner = await withDb(env.OWNER_DATABASE_URL, async (db) => (await db.query<{ n: number }>(unfiltered)).rows[0]!.n);
    expect(asOwner).toBeGreaterThan(aOnly);
    // test/query-check.test.ts is the check that catches this one.
  }, 180_000);
});
