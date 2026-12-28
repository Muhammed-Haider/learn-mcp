import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { withDb } from "../src/db/client";
import { logSafe } from "../src/tools/errors";

// The gaps row-level security doesn't cover by itself (book lesson 19.10),
// checked in the catalogue of the real test database.

// The five sales tables, each company's settings (migration 0008), and the
// policy documents and passages for search by meaning (migration 0009), and
// the bulk imports and their failed rows (migration 0013), and the sales
// reports (migration 0014).
const TABLES = [
  "categories", "customers", "products", "orders", "order_items", "company_settings",
  "policy_documents", "policy_passages", "imports", "import_failed_rows", "reports",
];

const asOwner = <T>(sql: string, params: unknown[] = []) =>
  withDb(env.OWNER_DATABASE_URL, async (db) => (await db.query(sql, params)).rows as T[]);

describe("row-level security is on, forced and written right", () => {
  it("is enabled and forced on every business table", async () => {
    const rows = await asOwner<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(
      `SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class
        WHERE relnamespace = 'public'::regnamespace AND relname = ANY($1) ORDER BY relname`,
      [TABLES],
    );
    expect(rows).toHaveLength(TABLES.length);
    for (const r of rows) expect(r, r.relname).toMatchObject({ relrowsecurity: true, relforcerowsecurity: true });
  });

  it("has one policy per table, for every role, checking the company on read AND write", async () => {
    const rows = await asOwner<{ tablename: string; roles: string[] | string; qual: string; with_check: string }>(
      `SELECT tablename, roles, qual, with_check FROM pg_policies
        WHERE schemaname = 'public' AND tablename = ANY($1) ORDER BY tablename`,
      [TABLES],
    );
    expect(rows.map((r) => r.tablename).sort()).toEqual([...TABLES].sort());
    for (const r of rows) {
      expect(String(r.roles), r.tablename).toContain("public");
      expect(r.qual, r.tablename).toMatch(/org_id = current_setting\('app\.tenant_id'::text, true\)/);
      expect(r.with_check, r.tablename).toMatch(/org_id = current_setting\('app\.tenant_id'::text, true\)/);
    }
  });
});

describe("the tenants table (db/migrations/0007)", () => {
  it("has row-level security forced, and only two policies: read your own row, add your own row as shared", async () => {
    const [table] = await asOwner<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(
      `SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'public.tenants'::regclass`,
    );
    expect(table).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
    const policies = await asOwner<{ cmd: string; qual: string | null; with_check: string | null }>(
      `SELECT cmd, qual, with_check FROM pg_policies WHERE schemaname = 'public' AND tablename = 'tenants' ORDER BY cmd`,
    );
    expect(policies.map((p) => p.cmd)).toEqual(["INSERT", "SELECT"]);
    const [insert, select] = policies;
    expect(select!.qual).toMatch(/org_id = current_setting\('app\.tenant_id'::text, true\)/);
    expect(insert!.with_check).toMatch(/org_id = current_setting\('app\.tenant_id'::text, true\)/);
    expect(insert!.with_check).toContain("'shared'");
  });

  it("gives the connector no right to change or remove a row, so no request can move a company", async () => {
    const [rights] = await asOwner<Record<string, boolean>>(
      `SELECT has_table_privilege('stockroom_app', 'public.tenants', 'UPDATE')   AS update,
              has_table_privilege('stockroom_app', 'public.tenants', 'DELETE')   AS delete,
              has_table_privilege('stockroom_app', 'public.tenants', 'TRUNCATE') AS truncate`,
    );
    expect(rights).toEqual({ update: false, delete: false, truncate: false });
  });
});

describe("the gaps around it", () => {
  it("lets neither the owner nor the connector TRUNCATE a business table", async () => {
    const rows = await asOwner<{ who: string; tbl: string; can: boolean }>(
      `SELECT r.who, t.tbl, has_table_privilege(r.who, 'public.' || t.tbl, 'TRUNCATE') AS can
         FROM unnest(ARRAY[current_user::text, 'stockroom_app']) AS r(who), unnest($1::text[]) AS t(tbl)`,
      [TABLES],
    );
    expect(rows.filter((r) => r.can)).toEqual([]);
  });

  it("gives the connector no SECURITY DEFINER function, which would run with its owner's rights", async () => {
    const rows = await asOwner(
      `SELECT p.oid::regprocedure::text AS fn FROM pg_proc p
        WHERE p.prosecdef AND p.pronamespace IN ('public'::regnamespace, 'staging'::regnamespace)
          AND has_function_privilege('stockroom_app', p.oid, 'EXECUTE')`,
    );
    expect(rows).toEqual([]);
  });

  it("gives the connector no view that reads as its owner, and no materialized view (neither obeys the caller's policies)", async () => {
    const rows = await asOwner(
      `SELECT c.oid::regclass::text AS relation FROM pg_class c
        WHERE c.relnamespace IN ('public'::regnamespace, 'staging'::regnamespace)
          AND c.relkind IN ('v', 'm')
          AND has_table_privilege('stockroom_app', c.oid, 'SELECT')
          AND (c.relkind = 'm' OR NOT coalesce('security_invoker=true' = ANY (c.reloptions), false))`,
    );
    expect(rows).toEqual([]);
  });

  it("keeps rows out of the logs: only an error's kind, code and message are logged, never the row in its detail", () => {
    const pgError = Object.assign(new Error("duplicate key value violates unique constraint \"customers_org_id_email_key\""), {
      code: "23505",
      detail: "Key (org_id, email)=(org-a, ali@example.com) already exists.",
    });
    const logged = JSON.stringify(logSafe(pgError));
    expect(logged).toContain("23505");
    expect(logged).not.toContain("ali@example.com");
  });
});
