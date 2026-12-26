import { describe, expect, it } from "vitest";
import { MAX_CSV_BYTES, parseOrderCsv } from "../src/imports/csv";
import { orderImportMessage, toMessages } from "../src/imports/message";

// The CSV reader and the message shape. No database, so these run in a second.

const HEADER = "order_date,customer,product,quantity,unit_price";
const rowsOf = (csv: string) => {
  const parsed = parseOrderCsv(csv);
  if (!parsed.ok) throw new Error(parsed.problem);
  return parsed.rows;
};
const problemOf = (csv: string) => {
  const parsed = parseOrderCsv(csv);
  return parsed.ok ? null : parsed.problem;
};
const line = (n: number) => `2026-01-05,Ayesha Traders,USB-C Cable 1m,${n},450`;
const file = (count: number) => [HEADER, ...Array.from({ length: count }, (_, i) => line(i + 1))].join("\n");

describe("reading the CSV", () => {
  it("numbers rows as a spreadsheet does, counting blank lines but skipping them", () => {
    expect(rowsOf(`${HEADER}\n${line(1)}\n\n${line(2)}\n\n`).map((r) => r.row)).toEqual([2, 4]);
  });

  it("reads quotes, doubled quotes, and commas and line breaks inside quotes", () => {
    expect(rowsOf(`${HEADER}\n2026-01-05,"Ali, Sons","15"" Stand\nBlack", 2 ,1200`)).toEqual([
      { row: 2, cells: ["2026-01-05", "Ali, Sons", '15" Stand\nBlack', "2", "1200"] },
    ]);
  });

  it("accepts Windows line endings and Excel's invisible first character", () => {
    expect(rowsOf(`\ufeff${HEADER}\r\n${line(3)}\r\n`)).toEqual([{ row: 2, cells: line(3).split(",") }]);
  });

  it("accepts the columns in any order and case, and puts the cells in ours", () => {
    expect(rowsOf(" Quantity,PRODUCT,unit_price,customer,Order_Date\n4,Mouse,900,Ali,2026-02-01")).toEqual([
      { row: 2, cells: ["2026-02-01", "Ali", "Mouse", "4", "900"] },
    ]);
  });

  it("passes on a row with the wrong number of cells, for the consumer to report", () => {
    expect(rowsOf(`${HEADER}\n2026-01-05,Ali\n${line(1)}`)[0]).toEqual({ row: 2, cellCount: 2 });
  });
});

describe("refusing the whole file", () => {
  it.each([
    ["a missing column", "order_date,customer,product,quantity\n1,2,3,4", /missing: unit_price/],
    ["a repeated column", `${HEADER},customer\n1,2,3,4,5,6`, /given twice: customer/],
    ["an unknown column, by position only", `${HEADER},SECRET-HEADING\n1,2,3,4,5,6`, /not known: column 6\)/],
    ["no header", `\n${line(1)}`, /first line must be the header/],
    ["no orders", `${HEADER}\n\n`, /no orders/],
    ["501 orders", file(501), /501 orders, and the most is 500/],
    ["too many bytes, counted in UTF-8", `${HEADER}\n${"é".repeat(MAX_CSV_BYTES / 2)}`, /bytes, and the most is 60000/],
    ["a cell over 300 characters", `${HEADER}\n2026-01-05,${"x".repeat(301)},Mouse,1,900`, /at most 300 characters.*row 2/],
    ["a quote never closed", `${HEADER}\n2026-01-05,"Ali,Mouse,1,900`, /never closed/],
    ["control characters", `${HEADER}\n2026-01-05,Ali\u0001,Mouse,1,900`, /control characters/],
  ])("for %s", (_what, csv, expected) => {
    expect(problemOf(csv)).toMatch(expected);
    expect(problemOf(csv)).not.toMatch(/SECRET-HEADING|Ali/);
  });

  it("accepts exactly 500 orders", () => {
    expect(rowsOf(file(500))).toHaveLength(500);
  });
});

describe("the messages", () => {
  // Ids as long as Better Auth's.
  const tenant = { orgId: "o".repeat(32), userId: "u".repeat(32), requestId: crypto.randomUUID() };
  const importId = crypto.randomUUID();
  const size = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;

  it("hold at most 50 rows each and match the shared schema", () => {
    const messages = toMessages(tenant, importId, rowsOf(file(120)));
    expect(messages.map((m) => m.rows.length)).toEqual([50, 50, 20]);
    for (const message of messages) expect(orderImportMessage.parse(message)).toEqual(message);
  });

  it("stay under Cloudflare's limits for the largest files we accept", () => {
    // A backslash is the worst character: one byte in the file, two in JSON.
    const fill = (rows: number) => {
      const budget = MAX_CSV_BYTES - HEADER.length - rows * 5;
      const perCell = Math.min(300, Math.floor(budget / rows / 5));
      return [HEADER, ...Array.from({ length: rows }, () => Array(5).fill("\\".repeat(perCell)).join(","))].join("\n");
    };
    const sizes = [40, 50, 500].map((count) => {
      const messages = toMessages(tenant, importId, rowsOf(fill(count)));
      return { count, largest: Math.max(...messages.map(size)), batch: messages.reduce((sum, m) => sum + size(m), 0) };
    });
    // A row of thousands of empty cells travels as a count, so it stays tiny.
    expect(size(toMessages(tenant, importId, rowsOf(`${HEADER}\n${",".repeat(59_000)}`)))).toBeLessThan(500);
    console.log(`largest messages and batches in bytes: ${JSON.stringify(sizes)}`);
    for (const { largest, batch } of sizes) {
      expect(largest).toBeLessThan(128_000 - 100); // Cloudflare counts about 100 bytes of its own
      expect(batch).toBeLessThan(256_000);
    }
  });
});
