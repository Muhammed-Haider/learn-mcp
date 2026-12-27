import type pg from "pg";
import { isoDate } from "../tools/dates";
import { orderCustomer, orderDate, orderItem } from "../tools/order-input";
import { COLUMNS, type ImportRow } from "./message";

// Decides, row by row, whether a CSV row can become an order. The limits are
// create_order's own (src/tools/order-input.ts), so an import can't record
// something create_order would refuse.
//
// Every reason is a fixed sentence that names the column. It never repeats
// the cell: imported text is untrusted, and a reason may later be read by the
// model, which a cell could try to instruct.

export interface GoodRow {
  row: number;
  date: string;
  customerId: string;
  productId: string;
  quantity: number;
  // Text, not a number, so no digit is lost on the way to numeric(10,2).
  unitPrice: string;
}
export interface FailedRow {
  row: number;
  reason: string;
}

export const REASONS = {
  cellCount: `The row must have exactly ${COLUMNS.length} values, one for each column. Put a value that holds a comma in double quotes.`,
  date: "order_date must be a real date written as YYYY-MM-DD.",
  futureDate: "order_date can't be in the future.",
  customer: "customer must be a name or email of 1 to 200 characters.",
  // The same words whether nobody has that customer or another company does.
  noCustomer: "customer isn't in your company's records. Use the exact name or email of an existing customer.",
  manyCustomers: "customer matches more than one customer. Use the customer's email.",
  product: "product must be a name of 1 to 200 characters.",
  noProduct: "product isn't in your company's catalogue. Use the exact product name.",
  manyProducts: "product matches more than one product in the catalogue.",
  quantity: "quantity must be a whole number from 1 to 10000, without commas or units.",
  price: "unit_price must be a number from 0 to 99999999.99 with at most 2 decimals, without commas or a currency sign.",
  notSaved: "The row couldn't be saved after several tries. It can be imported again in a new file.",
} as const;

// For each text ($2, by position), how many of this company's rows match it
// and the id of one. One query for the whole message, not one per row.
// lower() runs in Postgres on both sides, so both follow the same rules.
const MATCH_CUSTOMERS = `
  SELECT t.position::int AS position, count(*)::int AS matches, min(c.customer_id)::text AS id
    FROM unnest($2::text[]) WITH ORDINALITY AS t(value, position)
    JOIN customers c ON c.org_id = $1 AND (lower(c.email) = lower(t.value) OR lower(c.name) = lower(t.value))
   GROUP BY t.position`;
const MATCH_PRODUCTS = `
  SELECT t.position::int AS position, count(*)::int AS matches, min(p.product_id)::text AS id
    FROM unnest($2::text[]) WITH ORDINALITY AS t(value, position)
    JOIN products p ON p.org_id = $1 AND lower(p.name) = lower(t.value)
   GROUP BY t.position`;

type Match = { matches: number; id: string };

async function matchAll(client: pg.Client, sql: string, orgId: string, values: string[]): Promise<Map<string, Match>> {
  const distinct = [...new Set(values)];
  if (distinct.length === 0) return new Map();
  const { rows } = await client.query<Match & { position: number }>(sql, [orgId, distinct]);
  return new Map(rows.map((r) => [distinct[r.position - 1]!, r]));
}

const goodText = (schema: { safeParse(value: unknown): { success: boolean } }, value: string) => schema.safeParse(value).success;

function dateProblem(text: string): string | null {
  // create_order's own rule: a real date, today or earlier. Postgres has no
  // year 0, though JavaScript does.
  if (goodText(orderDate, text) && !text.startsWith("0000")) return null;
  return goodText(isoDate("order"), text) && !text.startsWith("0000") ? REASONS.futureDate : REASONS.date;
}

export async function checkRows(client: pg.Client, orgId: string, rows: ImportRow[]): Promise<{ good: GoodRow[]; failed: FailedRow[] }> {
  const full = rows.flatMap((r) => ("cells" in r ? [r] : []));
  const customers = await matchAll(client, MATCH_CUSTOMERS, orgId, full.map((r) => r.cells[1]!).filter((v) => goodText(orderCustomer, v)));
  const products = await matchAll(client, MATCH_PRODUCTS, orgId, full.map((r) => r.cells[2]!).filter((v) => goodText(orderItem.shape.product, v)));

  const good: GoodRow[] = [];
  const failed: FailedRow[] = [];
  for (const r of rows) {
    if (!("cells" in r)) {
      failed.push({ row: r.row, reason: REASONS.cellCount });
      continue;
    }
    const [date, customer, product, quantity, unitPrice] = r.cells as [string, string, string, string, string];
    const buyer = customers.get(customer);
    const item = products.get(product);
    // Every problem of the row at once, so the user can fix it in one go.
    const problems = [
      dateProblem(date),
      !goodText(orderCustomer, customer) ? REASONS.customer : !buyer ? REASONS.noCustomer : buyer.matches > 1 ? REASONS.manyCustomers : null,
      !goodText(orderItem.shape.product, product) ? REASONS.product : !item ? REASONS.noProduct : item.matches > 1 ? REASONS.manyProducts : null,
      /^\d{1,5}$/.test(quantity) && orderItem.shape.quantity.safeParse(Number(quantity)).success ? null : REASONS.quantity,
      /^\d{1,8}(\.\d{1,2})?$/.test(unitPrice) ? null : REASONS.price,
    ].filter((p) => p !== null);
    if (problems.length > 0) failed.push({ row: r.row, reason: problems.join(" ") });
    else good.push({ row: r.row, date, customerId: buyer!.id, productId: item!.id, quantity: Number(quantity), unitPrice });
  }
  return { good, failed };
}
