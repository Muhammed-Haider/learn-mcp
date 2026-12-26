import { COLUMNS, type ImportRow } from "./message";

// Turns CSV text into rows, or says what is wrong with the file. Only the
// file is checked here: its size, header and quotes. Whether a date is real
// or a customer exists is checked row by row in the queue consumer.
//
// No problem text repeats what is in the file, only positions and our own
// column names: a cell could hold a customer's details, or words meant to
// steer the model.

export const MAX_ROWS = 500;
export const MAX_CELL_CHARS = 300;
// Keeps the CSV small in the model's context, and every queue message under
// Cloudflare's 128 KB (a sendBatch: 256 KB), even if every character has to
// be escaped. test/bulk-import.test.ts measures the worst case.
export const MAX_CSV_BYTES = 60_000;

export type CsvResult = { ok: true; rows: ImportRow[] } | { ok: false; problem: string };

export function parseOrderCsv(text: string): CsvResult {
  const bytes = new TextEncoder().encode(text).byteLength;
  if (bytes > MAX_CSV_BYTES) {
    return problem(`The CSV is ${bytes} bytes, and the most is ${MAX_CSV_BYTES}. Split it into smaller files, each with the header.`);
  }
  // Control characters other than tab and line breaks: not text, so probably
  // not a CSV. They would also take six times their size in a message.
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text)) return problem("The CSV holds control characters. Send plain text.");

  // Excel puts an invisible mark (a BOM) before the first column's name.
  const records = readRecords(text.replace(/^\ufeff/, ""));
  if (!records) return problem('A value starts with a double quote that is never closed. Check the " characters.');
  const [header, ...data] = records;
  if (!header || isBlank(header)) return problem(`The first line must be the header: ${COLUMNS.join(",")}.`);

  const names = header.map((name) => name.trim().toLowerCase());
  const missing = COLUMNS.filter((column) => !names.includes(column));
  const repeated = COLUMNS.filter((column) => names.indexOf(column) !== names.lastIndexOf(column));
  const unknown = names.flatMap((name, i) => ((COLUMNS as readonly string[]).includes(name) ? [] : [i + 1]));
  if (missing.length + repeated.length + unknown.length > 0) {
    const faults = [
      missing.length > 0 && `missing: ${missing.join(", ")}`,
      repeated.length > 0 && `given twice: ${repeated.join(", ")}`,
      unknown.length > 0 && `not known: column ${listed(unknown)}`,
    ].filter(Boolean);
    return problem(`The header is wrong (${faults.join("; ")}). It needs exactly these columns: ${COLUMNS.join(",")}.`);
  }
  const positions = COLUMNS.map((column) => names.indexOf(column));

  const rows: ImportRow[] = [];
  const tooLong: number[] = [];
  data.forEach((cells, i) => {
    // Blank lines are skipped but still counted, so the numbers match the
    // spreadsheet, where the header is row 1.
    if (isBlank(cells)) return;
    const row = i + 2;
    if (cells.some((cell) => cell.length > MAX_CELL_CHARS)) tooLong.push(row);
    rows.push(cells.length === COLUMNS.length ? { row, cells: positions.map((p) => cells[p]!.trim()) } : { row, cellCount: cells.length });
  });

  if (rows.length === 0) return problem("The CSV has a header but no orders.");
  if (rows.length > MAX_ROWS) return problem(`The CSV has ${rows.length} orders, and the most is ${MAX_ROWS}. Split it into smaller files, each with the header.`);
  if (tooLong.length > 0) return problem(`A value can be at most ${MAX_CELL_CHARS} characters. Shorten the one in row ${listed(tooLong)}.`);
  return { ok: true, rows };
}

function problem(text: string): CsvResult {
  return { ok: false, problem: text };
}

const isBlank = (cells: string[]) => cells.length === 1 && cells[0]!.trim() === "";

// "4, 7, 9", or the first five and how many more.
const listed = (numbers: number[]) => numbers.slice(0, 5).join(", ") + (numbers.length > 5 ? ` and ${numbers.length - 5} more` : "");

// Reads the CSV one character at a time, because splitting on commas and line
// breaks would break a quoted value such as "Cable, 1m". Two double quotes
// inside a quoted value mean one. Returns null if a quote is never closed.
function readRecords(text: string): string[][] | null {
  const records: string[][] = [];
  let record: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c !== '"') cell += c;
      else if (text[i + 1] === '"') cell += text[++i];
      else quoted = false;
    } else if (c === '"' && cell.trim() === "") {
      quoted = true;
      cell = "";
    } else if (c === ",") {
      record.push(cell);
      cell = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++; // Windows line endings
      records.push([...record, cell]);
      record = [];
      cell = "";
    } else {
      cell += c;
    }
  }
  if (quoted) return null;
  if (cell !== "" || record.length > 0) records.push([...record, cell]);
  return records;
}
