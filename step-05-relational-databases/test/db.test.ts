import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { DatabaseUnavailableError, readOnlyDb, withDb } from "../src/db/client";

// These run against the throwaway Neon branch made for this test run (see
// test/neon-test-branch.ts), through the same pg driver the Worker uses.

describe("withDb", () => {
  it("connects to the test branch from inside the Workers runtime and runs a query", async () => {
    const rows = await withDb(env.DATABASE_URL, async (db) => (await db.query<{ one: number }>("SELECT 1 AS one")).rows);
    expect(rows).toEqual([{ one: 1 }]);
  });

  it("finds the migrations table the runner created on the test branch", async () => {
    const exists = await withDb(env.DATABASE_URL, async (db) => {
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
    await expect(withDb(env.DATABASE_URL, (db) => db.query("SELECT no_such_column FROM schema_migrations"))).rejects.toThrow(
      /no_such_column/,
    );
  });
});

describe("readOnlyDb, the runner the tools use", () => {
  it("lets Postgres refuse any write, even one a buggy query tried", async () => {
    const db = readOnlyDb(env.DATABASE_URL);
    await expect(db((c) => c.query("DELETE FROM orders"))).rejects.toThrow(/read-only transaction/);
    await expect(withDb(env.DATABASE_URL, (c) => c.query("SELECT count(*) FROM orders"))).resolves.toBeTruthy();
  });

  it("stops a query that runs longer than 5 seconds", async () => {
    const db = readOnlyDb(env.DATABASE_URL);
    await expect(db((c) => c.query("SELECT pg_sleep(6)"))).rejects.toThrow(/statement timeout/);
  }, 20_000);
});
