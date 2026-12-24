import { describe, expect, it } from "vitest";
import { planMigrations } from "../scripts/lib/migration-plan";
import { dedicatedDatabases } from "../scripts/lib/tenant-databases";

const a = { name: "0001_first.sql", checksum: "aaa" };
const b = { name: "0002_second.sql", checksum: "bbb" };

describe("planMigrations", () => {
  it("runs every file, in number order, on a fresh database", () => {
    expect(planMigrations([b, a], [])).toEqual([a, b]);
  });

  it("skips files that already ran, so a second run does nothing", () => {
    expect(planMigrations([a, b], [a, b])).toEqual([]);
    expect(planMigrations([a, b], [a])).toEqual([b]);
  });

  it("refuses a file that was edited after it ran", () => {
    expect(() => planMigrations([{ ...a, checksum: "changed" }], [a])).toThrow(/changed after it ran/);
  });

  it("refuses when a file that ran has been deleted", () => {
    expect(() => planMigrations([b], [a, b])).toThrow(/files are gone: 0001_first.sql/);
  });

  it("refuses a badly named file, because the order comes from the name", () => {
    expect(() => planMigrations([{ name: "first.sql", checksum: "x" }], [])).toThrow(/must be named like/);
  });
});

describe("dedicatedDatabases (npm run db:migrate:all)", () => {
  const env = {
    MIGRATION_DATABASE_URL: "postgres://shared",
    MIGRATION_DATABASE_URL_HYPERDRIVE_DEDICATED_1: "postgres://one",
    MIGRATION_DATABASE_URL_HYPERDRIVE_DEDICATED_2: "postgres://two",
  };

  it("includes every database the tenants table names and every one set up in .env", () => {
    expect(dedicatedDatabases(["HYPERDRIVE_DEDICATED_1"], env)).toEqual([
      { name: "HYPERDRIVE_DEDICATED_1", url: "postgres://one" },
      { name: "HYPERDRIVE_DEDICATED_2", url: "postgres://two" },
    ]);
  });

  it("refuses to run when a registered company's database has no URL, so none is left behind", () => {
    expect(() => dedicatedDatabases(["HYPERDRIVE_DEDICATED_3"], env)).toThrow(/MIGRATION_DATABASE_URL_HYPERDRIVE_DEDICATED_3/);
  });

  it("has nothing to do with no dedicated companies", () => {
    expect(dedicatedDatabases([], { MIGRATION_DATABASE_URL: "postgres://shared" })).toEqual([]);
  });
});
