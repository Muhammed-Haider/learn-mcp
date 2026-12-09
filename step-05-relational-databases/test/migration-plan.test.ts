import { describe, expect, it } from "vitest";
import { planMigrations } from "../scripts/lib/migration-plan";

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
