import { z } from "zod";
import { isCalendarYear, monthCode, monthName, type Period } from "./period";
import type { ReportRow } from "./read";
import type { StoredSummary } from "./reports";

// How a report is shown to the model. get_report_status and the report's task
// (src/tasks/report-tasks.ts) share it, so both say the same thing.

const TOP = 5;

export const shortSummary = z.object({
  revenue: z.number(),
  orders: z.number(),
  units: z.number(),
  customers: z.number(),
  best_month: z.object({ month: z.string(), revenue: z.number() }),
  months: z.array(z.object({ month: z.string(), orders: z.number(), revenue: z.number() })),
  top_products: z.array(z.object({ name: z.string(), revenue: z.number() })),
  top_customers: z.array(z.object({ name: z.string(), revenue: z.number() })),
});
export type ShortSummary = z.infer<typeof shortSummary>;

export function stepInWords(step: string): string {
  const page = /^load-page-(\d+)$/.exec(step);
  if (page) return `reading the year's orders, page ${page[1]}`;
  const words: Record<string, string> = {
    "check-start": "checking the request and counting the orders",
    "compute-totals": "adding up the totals and saving the draft",
    "awaiting-input": "waiting for the user to confirm the long period",
    "awaiting-approval": "waiting for an admin's approval",
    published: "published",
  };
  return words[step] ?? step;
}

// The same with real numbers, for a task's status message. A page is only
// saved when it is full, so the pages read so far give the size of one.
export function progressInWords(row: Pick<ReportRow, "current_step" | "order_count" | "orders_read">): string {
  const page = Number(/^load-page-(\d+)$/.exec(row.current_step)?.[1]);
  if (!page || row.order_count === null) return stepInWords(row.current_step);
  const n = (value: number) => value.toLocaleString("en-US");
  const pages = page > 1 && row.orders_read > 0 ? ` of about ${Math.ceil(row.order_count / (row.orders_read / (page - 1)))}` : "";
  return `reading the orders, page ${page}${pages}, ${n(row.orders_read)} of ${n(row.order_count)} orders read`;
}

// Five products and customers, with names cut short, and one short line a
// month: enough to talk about, small enough for the model's context.
export function shorten(s: StoredSummary, period: Period): ShortSummary {
  const best = s.months.reduce((a, b) => (Number(b.revenue) > Number(a.revenue) ? b : a));
  const top = (list: { name: string; revenue: string }[]) => list.slice(0, TOP).map(({ name, revenue }) => ({ name: name.slice(0, 80), revenue: Number(revenue) }));
  return {
    revenue: Number(s.revenue),
    orders: s.orders,
    units: s.units,
    customers: s.customers,
    // The year is only needed when the report isn't about one.
    best_month: { month: isCalendarYear(period) ? monthName(s.year, best.month).split(" ")[0]! : monthName(s.year, best.month), revenue: Number(best.revenue) },
    months: s.months.map((m) => ({ month: monthCode(s.year, m.month), orders: m.orders, revenue: Number(m.revenue) })),
    top_products: top(s.top_products),
    top_customers: top(s.top_customers),
  };
}

export function summaryInWords(s: ShortSummary): string {
  const list = (rows: { name: string; revenue: number }[]) => rows.map((row) => `${row.name} (${row.revenue})`).join("; ");
  return [
    `Revenue ${s.revenue} from ${s.orders} orders, ${s.units} units and ${s.customers} customers. Best month: ${s.best_month.month} (${s.best_month.revenue}).`,
    `Revenue by month: ${s.months.map((m) => `${m.month} ${m.revenue}`).join("; ")}.`,
    `Top products by revenue: ${list(s.top_products)}.`,
    `Top customers by revenue: ${list(s.top_customers)}.`,
  ].join("\n");
}
