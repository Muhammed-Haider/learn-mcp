import { z } from "zod";
import type { TenantEnvelope } from "../tenant/context";

// What travels on the order-imports queue: up to 50 rows of one import. One
// schema for both ends: the tool builds messages of this type, and the
// consumer checks every message against it before trusting it.

export const COLUMNS = ["order_date", "customer", "product", "quantity", "unit_price"] as const;
export const ROWS_PER_MESSAGE = 50;

// The row's number in the spreadsheet (the header is row 1). With the import
// id it names this row for good, which is how a message delivered twice can't
// become two orders.
const row = z.number().int().min(2);

// The values are still text. The consumer checks them, so a bad row fails on
// its own with a reason and the rest of the import carries on.
const importRow = z.union([
  // The cells in the order of COLUMNS, whatever order the file had.
  z.strictObject({ row, cells: z.array(z.string()).length(COLUMNS.length) }),
  // A row with the wrong number of cells: which value belongs to which column
  // is unknown, so only the count travels, for the consumer to report.
  z.strictObject({ row, cellCount: z.number().int().min(1) }),
]);

export const orderImportMessage = z.strictObject({
  // Messages can wait in the queue while a new version is deployed, so each
  // says which shape it has.
  v: z.literal(1),
  // Which company and user this work is for (step 7). No role: the consumer
  // looks up the current one, because it may have changed by then.
  tenant: z.strictObject({ orgId: z.string().min(1), userId: z.string().min(1), requestId: z.string().min(1) }),
  importId: z.uuid(),
  rows: z
    .array(importRow)
    .min(1)
    .max(ROWS_PER_MESSAGE)
    .refine((rows) => new Set(rows.map((r) => r.row)).size === rows.length, "A row number appears twice"),
});

export type ImportRow = z.infer<typeof importRow>;
export type OrderImportMessage = z.infer<typeof orderImportMessage>;

export function toMessages(tenant: TenantEnvelope, importId: string, rows: ImportRow[]): OrderImportMessage[] {
  const messages: OrderImportMessage[] = [];
  for (let i = 0; i < rows.length; i += ROWS_PER_MESSAGE) {
    messages.push({ v: 1, tenant, importId, rows: rows.slice(i, i + ROWS_PER_MESSAGE) });
  }
  return messages;
}
