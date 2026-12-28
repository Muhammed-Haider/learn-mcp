import type pg from "pg";
import type { PageTotals, ReportTotals } from "./totals";

// The reports table (migration 0014) and the sums behind a report. As
// everywhere, the statements are fixed text, $1 is the company from the
// verified token, and row-level security filters by company as well.

export type ReportStatus = "running" | "awaiting_approval" | "published" | "refused" | "expired" | "failed";

// The user is part of the question, so a run whose params name the wrong
// person or company finds nothing. FOR UPDATE: two copies of one step take
// turns, so the second sees what the first did.
const LOCK_REPORT = `
  SELECT status FROM reports
   WHERE org_id = $1 AND report_id = $2::uuid AND started_by = $3
     FOR UPDATE`;

export async function lockReport(client: pg.Client, orgId: string, reportId: string, userId: string): Promise<ReportStatus | null> {
  return (await client.query<{ status: ReportStatus }>(LOCK_REPORT, [orgId, reportId, userId])).rows[0]?.status ?? null;
}

// coalesce keeps the FIRST value ever saved. If this step ran before and only
// its answer was lost, the retry gets the same id back, not a newer one.
const FREEZE_ORDERS = `
  UPDATE reports
     SET up_to_order_id = coalesce(up_to_order_id, (SELECT max(order_id) FROM orders WHERE org_id = $1)),
         updated_at = now()
   WHERE org_id = $1 AND report_id = $2::uuid AND status = 'running'
  RETURNING up_to_order_id::text AS id`;

const COUNT_ORDERS = `
  SELECT count(*)::int AS n FROM orders
   WHERE org_id = $1 AND order_id <= $2::bigint
     AND order_date >= make_date($3::int, 1, 1) AND order_date < make_date($3::int + 1, 1, 1)`;

// The newest order the report covers, and how many of the year's orders that is.
export async function freezeOrders(client: pg.Client, orgId: string, reportId: string, year: number): Promise<{ upToOrderId: string; orders: number }> {
  // Null when the company has no orders at all.
  const upToOrderId = (await client.query<{ id: string | null }>(FREEZE_ORDERS, [orgId, reportId])).rows[0]?.id ?? "0";
  const { n } = (await client.query<{ n: number }>(COUNT_ORDERS, [orgId, upToOrderId, year])).rows[0]!;
  return { upToOrderId, orders: n };
}

// One page: the next $5 orders after $2, with ALL their lines, added up by
// Postgres. Keyset, not OFFSET: "after order 1234" means the same however often
// it is asked. Doing the sums here keeps the Worker's own work small (10 ms of
// CPU a step on the free plan). numeric is exact, and * 100 makes hundredths.
const PAGE_TOTALS = `
  WITH page AS (
    SELECT order_id, customer_id, extract(month FROM order_date)::int AS month
      FROM orders
     WHERE org_id = $1 AND order_id > $2::bigint AND order_id <= $3::bigint
       AND order_date >= make_date($4::int, 1, 1) AND order_date < make_date($4::int + 1, 1, 1)
     ORDER BY order_id
     LIMIT $5
  ), lines AS (
    SELECT p.order_id, p.customer_id, p.month, i.product_id, i.quantity, i.quantity * i.unit_price AS amount
      FROM page p JOIN order_items i ON i.org_id = $1 AND i.order_id = p.order_id
  ), months AS (
    SELECT month, count(DISTINCT order_id)::int AS orders, sum(quantity)::bigint AS units, (sum(amount) * 100)::bigint::text AS cents
      FROM lines GROUP BY month
  ), products AS (
    SELECT product_id::text AS id, sum(quantity)::bigint AS units, (sum(amount) * 100)::bigint::text AS cents
      FROM lines GROUP BY product_id
  ), customers AS (
    SELECT customer_id::text AS id, count(DISTINCT order_id)::int AS orders, (sum(amount) * 100)::bigint::text AS cents
      FROM lines GROUP BY customer_id
  )
  SELECT (SELECT count(*)::int FROM page)          AS orders,
         (SELECT max(order_id)::text FROM page)    AS last_order_id,
         (SELECT coalesce(json_agg(m), '[]') FROM months m)    AS months,
         (SELECT coalesce(json_agg(p), '[]') FROM products p)  AS products,
         (SELECT coalesce(json_agg(c), '[]') FROM customers c) AS customers`;

export type Page = { orders: number; lastOrderId: string | null; totals: PageTotals };

export async function readPage(
  client: pg.Client,
  orgId: string,
  { year, after, upTo, size }: { year: number; after: string; upTo: string; size: number },
): Promise<Page> {
  const { rows } = await client.query<{ orders: number; last_order_id: string | null } & PageTotals>(PAGE_TOTALS, [orgId, after, upTo, year, size]);
  const { orders, last_order_id, months, products, customers } = rows[0]!;
  return { orders, lastOrderId: last_order_id, totals: { months, products, customers } };
}

// Every change below asks for the status it starts from and SETS values, never
// adds to them. So a second try writes the same thing, and a late copy of an
// old step can't pull a finished report back.
const SET_STEP = `
  UPDATE reports SET current_step = $3, updated_at = now()
   WHERE org_id = $1 AND report_id = $2::uuid AND status = 'running'`;

export async function setCurrentStep(client: pg.Client, orgId: string, reportId: string, step: string): Promise<void> {
  await client.query(SET_STEP, [orgId, reportId, step]);
}

// From either unfinished status, so a published report can never be ended.
// current_step stays as it is: it says where the report stopped.
const END_REPORT = `
  UPDATE reports SET status = $3, end_reason = $4, updated_at = now()
   WHERE org_id = $1 AND report_id = $2::uuid AND status IN ('running', 'awaiting_approval')`;

export async function endReport(client: pg.Client, orgId: string, reportId: string, status: "refused" | "expired" | "failed", reason: string): Promise<void> {
  await client.query(END_REPORT, [orgId, reportId, status, reason]);
}

// updated_at is when the draft was saved: nothing changes the row while it
// waits. The wait began just after that, so once it has run out, the draft is
// at least that old. The hour allows for clocks that differ a little.
const WAIT_IS_OVER = `
  SELECT updated_at <= now() - $3::interval + interval '1 hour' AS over FROM reports
   WHERE org_id = $1 AND report_id = $2::uuid AND status = 'awaiting_approval'`;

export async function waitIsOver(client: pg.Client, orgId: string, reportId: string, timeout: string): Promise<boolean> {
  return (await client.query<{ over: boolean }>(WAIT_IS_OVER, [orgId, reportId, timeout])).rows[0]?.over ?? false;
}

// updated_at is also when it was published: nothing changes the row after this.
const PUBLISH = `
  UPDATE reports SET status = 'published', current_step = 'published', approved_by = $3, updated_at = now()
   WHERE org_id = $1 AND report_id = $2::uuid AND status = 'awaiting_approval'`;

export async function publishDraft(client: pg.Client, orgId: string, reportId: string, approverId: string): Promise<void> {
  await client.query(PUBLISH, [orgId, reportId, approverId]);
}

const NAMES = `
  SELECT 'product' AS kind, product_id::text AS id, name FROM products WHERE org_id = $1 AND product_id = ANY ($2::bigint[])
  UNION ALL
  SELECT 'customer', customer_id::text, name FROM customers WHERE org_id = $1 AND customer_id = ANY ($3::bigint[])`;

const SAVE_DRAFT = `
  UPDATE reports SET status = 'awaiting_approval', current_step = 'awaiting-approval', summary = $3::jsonb, updated_at = now()
   WHERE org_id = $1 AND report_id = $2::uuid AND status = 'running'`;

// What reports.summary holds. Money is text with two decimals (see totals.ts).
export type StoredSummary = {
  year: number;
  orders: number;
  units: number;
  revenue: string;
  customers: number;
  products: number;
  months: ReportTotals["months"];
  top_products: { name: string; units: number; revenue: string }[];
  top_customers: { name: string; orders: number; revenue: string }[];
};

// The finished report, as it is stored. Names are looked up here, at the end
// and only for the top lists, so they never pass through the Workflow's storage.
export async function saveDraft(client: pg.Client, orgId: string, reportId: string, year: number, totals: ReportTotals): Promise<void> {
  const { rows } = await client.query<{ kind: string; id: string; name: string }>(NAMES, [
    orgId, totals.topProducts.map((p) => p.id), totals.topCustomers.map((c) => c.id),
  ]);
  const names = new Map(rows.map((r) => [`${r.kind}:${r.id}`, r.name]));
  const summary: StoredSummary = {
    year,
    orders: totals.orders,
    units: totals.units,
    revenue: totals.revenue,
    customers: totals.customers,
    products: totals.products,
    months: totals.months,
    top_products: totals.topProducts.map(({ id, ...p }) => ({ name: names.get(`product:${id}`) ?? "(removed product)", ...p })),
    top_customers: totals.topCustomers.map(({ id, ...c }) => ({ name: names.get(`customer:${id}`) ?? "(removed customer)", ...c })),
  };
  await client.query(SAVE_DRAFT, [orgId, reportId, JSON.stringify(summary)]);
}
