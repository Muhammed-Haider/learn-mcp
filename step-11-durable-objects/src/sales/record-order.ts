import type pg from "pg";
import {
  FIND_CUSTOMER,
  FIND_ORDER_BY_DRAFT,
  FIND_ORDER_LINES,
  FIND_PRODUCTS,
  INSERT_ORDER,
  INSERT_ORDER_ITEMS,
  LOCK_ORDER_NUMBERS,
  NEXT_ORDER_NO,
} from "./orders";

// The one way an order is recorded, used by create_order and submit_draft, so
// both apply the same checks. Call it inside a write transaction: the order
// and all its lines then fully exist or not at all. Prices come from the
// database (today's list price), never from the model or the draft.

// Something the model can fix: thrown inside the transaction, which rolls
// back, and turned into a tool error the model can act on.
export class FixableError extends Error {}

// The same words whether the customer doesn't exist or belongs to another
// company, so a caller can't learn what other companies have (book lesson
// 19.10). The text never repeats what the model sent, for the same reason.
export const NO_SUCH_CUSTOMER =
  "No customer with that name or email in your company. Check the spelling, or find customers with answer_business_question (best_customers).";
export const NO_SUCH_PRODUCT =
  "Some of those products aren't in your company's catalogue. Use the exact product names, for example from get_sales_summary grouped by product.";

export interface OrderRequest {
  customer: string;
  items: { product: string; quantity: number }[];
  date: string;
  // Set by submit_draft only. The same draft is never recorded twice.
  draftId?: string;
}

// A type, not an interface, so it can be a tool's structuredContent.
export type RecordedOrder = {
  order_id: string;
  order_no: string;
  order_date: string;
  customer: string;
  lines: { product: string; quantity: number; unit_price: number; amount: number }[];
  total: number;
};

export async function findCustomer(client: pg.Client, orgId: string, customer: string) {
  const rows = (await client.query<{ customer_id: string; name: string; email: string }>(FIND_CUSTOMER, [orgId, customer])).rows;
  if (rows.length === 0) throw new FixableError(NO_SUCH_CUSTOMER);
  if (rows.length > 1) throw new FixableError("More than one customer has that name. Give the customer's email instead.");
  return rows[0]!;
}

// Every product asked for, by its lower-case name, or a FixableError.
export async function findProducts(client: pg.Client, orgId: string, names: string[]) {
  const wanted = names.map((n) => n.toLowerCase());
  const rows = (await client.query<{ product_id: string; name: string }>(FIND_PRODUCTS, [orgId, wanted])).rows;
  if (rows.length !== names.length) throw new FixableError(NO_SUCH_PRODUCT);
  return new Map(rows.map((p) => [p.name.toLowerCase(), p]));
}

export async function recordOrder(
  client: pg.Client,
  orgId: string,
  { customer, items, date, draftId }: OrderRequest,
): Promise<{ order: RecordedOrder; alreadyRecorded: boolean }> {
  if (draftId) {
    // Take the lock BEFORE looking, so a submit running at the same moment has
    // either finished (and is found here) or waits for this one. And look
    // before checking anything else: once the order exists, a customer or
    // product renamed since must not turn a retry into an error.
    await client.query(LOCK_ORDER_NUMBERS, [orgId]);
    const existing = await findOrderByDraft(client, orgId, draftId);
    if (existing) return { order: existing, alreadyRecorded: true };
  }

  const buyer = await findCustomer(client, orgId, customer);
  const byName = await findProducts(client, orgId, items.map((i) => i.product));

  await client.query(LOCK_ORDER_NUMBERS, [orgId]);
  const orderNo = (await client.query<{ order_no: string }>(NEXT_ORDER_NO, [orgId])).rows[0]!.order_no;
  const orderId = (await client.query<{ order_id: string }>(INSERT_ORDER, [orgId, orderNo, buyer.customer_id, date, draftId ?? null])).rows[0]!.order_id;

  const ids = items.map((i) => byName.get(i.product.toLowerCase())!.product_id);
  const inserted = (
    await client.query<{ product_id: string; quantity: number; unit_price: number }>(INSERT_ORDER_ITEMS, [
      orgId,
      orderId,
      ids,
      items.map((i) => i.quantity),
    ])
  ).rows;
  const nameOf = new Map([...byName.values()].map((p) => [p.product_id, p.name]));
  const lines = inserted.map((l) => ({ product: nameOf.get(l.product_id)!, quantity: l.quantity, unit_price: l.unit_price }));
  return {
    order: withTotals({ order_id: orderId, order_no: orderNo, order_date: date, customer: buyer.name }, lines),
    alreadyRecorded: false,
  };
}

async function findOrderByDraft(client: pg.Client, orgId: string, draftId: string): Promise<RecordedOrder | null> {
  const head = (
    await client.query<{ order_id: string; order_no: string; order_date: string; customer: string }>(FIND_ORDER_BY_DRAFT, [orgId, draftId])
  ).rows[0];
  if (!head) return null;
  const lines = (await client.query<{ product: string; quantity: number; unit_price: number }>(FIND_ORDER_LINES, [orgId, head.order_id])).rows;
  return withTotals(head, lines);
}

export const roundMoney = (n: number) => Math.round(n * 100) / 100;

function withTotals(
  head: Pick<RecordedOrder, "order_id" | "order_no" | "order_date" | "customer">,
  rows: { product: string; quantity: number; unit_price: number }[],
): RecordedOrder {
  const lines = rows.map((l) => ({ ...l, amount: roundMoney(l.quantity * l.unit_price) }));
  return { ...head, lines, total: roundMoney(lines.reduce((sum, l) => sum + l.amount, 0)) };
}
