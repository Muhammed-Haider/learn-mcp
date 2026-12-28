import { z } from "zod";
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
    "awaiting-approval": "waiting for an admin's approval",
    published: "published",
  };
  return words[step] ?? step;
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

// Five of each, with names cut short: enough to talk about, small enough for
// the model's context.
export function shorten(s: StoredSummary): ShortSummary {
  const best = s.months.reduce((a, b) => (Number(b.revenue) > Number(a.revenue) ? b : a));
  const top = (list: { name: string; revenue: string }[]) => list.slice(0, TOP).map(({ name, revenue }) => ({ name: name.slice(0, 80), revenue: Number(revenue) }));
  return {
    revenue: Number(s.revenue),
    orders: s.orders,
    units: s.units,
    customers: s.customers,
    best_month: { month: MONTHS[best.month - 1]!, revenue: Number(best.revenue) },
    top_products: top(s.top_products),
    top_customers: top(s.top_customers),
  };
}

export function summaryInWords(s: ShortSummary): string {
  const list = (rows: { name: string; revenue: number }[]) => rows.map((row) => `${row.name} (${row.revenue})`).join("; ");
  return [
    `Revenue ${s.revenue} from ${s.orders} orders, ${s.units} units and ${s.customers} customers. Best month: ${s.best_month.month} (${s.best_month.revenue}).`,
    `Top products by revenue: ${list(s.top_products)}.`,
    `Top customers by revenue: ${list(s.top_customers)}.`,
  ].join("\n");
}
