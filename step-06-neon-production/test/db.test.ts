import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { DatabaseUnavailableError, forTenant, withDb } from "../src/db/client";

// These run against the throwaway Neon branch made for this test run (see
// test/neon-test-branch.ts), through the same pg driver and the same
// HYPERDRIVE binding the Worker uses, so as the connector role.

const app = () => env.HYPERDRIVE.connectionString;

describe("withDb", () => {
  it("connects through the HYPERDRIVE binding from inside the Workers runtime, as the connector role", async () => {
    const rows = await withDb(app(), async (db) => (await db.query<{ who: string }>("SELECT current_user AS who")).rows);
    expect(rows).toEqual([{ who: "stockroom_app" }]);
  });

  it("finds the migrations table the runner created on the test branch", async () => {
    const exists = await withDb(env.OWNER_DATABASE_URL, async (db) => {
      const { rows } = await db.query<{ t: string | null }>("SELECT to_regclass('public.schema_migrations')::text AS t");
      return rows[0]?.t;
    });
    expect(exists).toBe("schema_migrations");
  });

  it("turns a database it can't reach into DatabaseUnavailableError instead of crashing", async () => {
    // Nothing listens on port 1, so the connection is refused at once.
    const unreachable = "postgresql://nobody:nothing@127.0.0.1:1/none";
    await expect(withDb(unreachable, async () => "never runs")).rejects.toBeInstanceOf(DatabaseUnavailableError);
  });

  it("passes a wrong SQL statement back as an error, which a mock would have accepted", async () => {
    await expect(withDb(app(), (db) => db.query("SELECT no_such_column FROM orders"))).rejects.toThrow(/no_such_column/);
  });
});

describe("forTenant, the only runner the tools get", () => {
  it("sets the caller's company for its transaction", async () => {
    const db = forTenant(app(), "org-a");
    const tenant = await db(async (c) => (await c.query<{ t: string }>("SELECT current_setting('app.tenant_id') AS t")).rows[0]?.t);
    expect(tenant).toBe("org-a");
  });

  it("forgets the company when the transaction ends, so a pooled connection can't carry it to the next request", async () => {
    // What forTenant does, by hand, on ONE connection: set the company with
    // is_local = true, commit, and look again on the same connection.
    const after = await withDb(app(), async (c) => {
      await c.query("BEGIN");
      await c.query("SELECT set_config('app.tenant_id', 'org-a', true)");
      await c.query("COMMIT");
      return (await c.query<{ t: string | null }>("SELECT current_setting('app.tenant_id', true) AS t")).rows[0]?.t;
    });
    // Postgres keeps an empty string (not the company) once a custom setting
    // has existed in the session.
    expect(after ?? "").toBe("");
  });

  it("refuses to run without a company", () => {
    expect(() => forTenant(app(), "")).toThrow(/company/);
  });

  it("lets Postgres refuse any write in a read tool, even one a buggy query tried", async () => {
    const db = forTenant(app(), "org-a");
    await expect(db((c) => c.query("INSERT INTO orders (org_id, order_no, customer_id, order_date) VALUES ('org-a', 'SO-9999', 1, now())"))).rejects.toThrow(
      /read-only transaction/,
    );
  });

  it("stops a query that runs longer than 5 seconds", async () => {
    const db = forTenant(app(), "org-a");
    await expect(db((c) => c.query("SELECT pg_sleep(6)"))).rejects.toThrow(/statement timeout/);
  }, 20_000);
});
