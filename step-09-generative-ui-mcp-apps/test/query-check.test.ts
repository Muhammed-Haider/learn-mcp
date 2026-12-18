/// <reference types="vite/client" />
import { describe, expect, it } from "vitest";

// The check that catches what the data matrix can't (book lesson 19.12): a
// business query with no org_id filter. Row-level security hides the other
// company's rows, so every test still passes; but the query would leak the
// moment it ran as a role that bypasses row-level security, or if a policy
// were dropped. So this reads the SQL itself.
//
// Rule: every SQL text in src/ that reads a business table (FROM or JOIN one
// of the five) must also compare org_id. Writes are guarded separately by
// the policies' WITH CHECK, which the data matrix tests.

const BUSINESS_READ = /\b(?:FROM|JOIN)\s+(categories|customers|products|orders|order_items)\b/;
const COMPANY_FILTER = /\borg_id\s*=/;

export function queriesWithoutCompanyFilter(files: Record<string, string>): string[] {
  const found: string[] = [];
  for (const [file, source] of Object.entries(files)) {
    // Every template literal: our SQL always lives in backticks.
    for (const match of source.matchAll(/`[^`]*`/g)) {
      const sql = match[0];
      if (BUSINESS_READ.test(sql) && !COMPANY_FILTER.test(sql)) {
        const line = source.slice(0, match.index).split("\n").length;
        found.push(`${file}:${line}`);
      }
    }
  }
  return found;
}

// Vite reads the source files as text when the tests are built, because the
// tests themselves run inside the Workers runtime, which has no file system.
const sources = import.meta.glob("../src/**/*.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>;

describe("the query check", () => {
  it("reads every source file in src/", () => {
    expect(Object.keys(sources).length).toBeGreaterThan(10);
  });

  it("finds an org_id filter in every query that reads a business table", () => {
    expect(queriesWithoutCompanyFilter(sources)).toEqual([]);
  });

  it("catches planted bug 3, a query with no org_id filter, which the data matrix can't", () => {
    const planted = { "planted.ts": "const LEAKY = `SELECT order_no FROM orders ORDER BY order_date DESC`;" };
    expect(queriesWithoutCompanyFilter(planted)).toEqual(["planted.ts:1"]);
  });
});
