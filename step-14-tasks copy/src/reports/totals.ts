// Adding up the pages of a report. Pure arithmetic: no database, no clock.
//
// MONEY IS TEXT, IN HUNDREDTHS. A JavaScript number is a floating-point number,
// and adding many of them drifts (0.1 + 0.2 is not 0.3). Postgres adds exactly
// and sends hundredths as text ("12345" is 123.45); BigInt adds those exactly.
// Text also survives being saved as a step's result, whatever its size.

export type MonthTotal = { month: number; orders: number; units: number; cents: string };
export type ProductTotal = { id: string; units: number; cents: string };
export type CustomerTotal = { id: string; orders: number; cents: string };

// What one load-page step saves: totals and ids, never the orders themselves.
// A step's result can be at most 1 MiB, and it stays in Cloudflare's storage
// after the run, so no customer names go in it.
export type PageTotals = { months: MonthTotal[]; products: ProductTotal[]; customers: CustomerTotal[] };

export type ReportTotals = {
  orders: number;
  units: number;
  revenue: string;
  customers: number;
  products: number;
  months: { month: number; orders: number; units: number; revenue: string }[];
  topProducts: { id: string; units: number; revenue: string }[];
  topCustomers: { id: string; orders: number; revenue: string }[];
};

export const TOP = 10;

// "12345" -> "123.45". Amounts are never negative (quantity and price can't be).
export function fromCents(cents: bigint): string {
  const text = cents.toString().padStart(3, "0");
  return `${text.slice(0, -2)}.${text.slice(-2)}`;
}

// Highest revenue first; equal revenue by id, so the order is always the same.
type Ranked = { id: string; cents: bigint };
function byRevenue(a: Ranked, b: Ranked): number {
  if (a.cents !== b.cents) return a.cents > b.cents ? -1 : 1;
  return BigInt(a.id) < BigInt(b.id) ? -1 : 1;
}

// An order is on exactly one page, with all its lines, so adding the pages'
// order counts never counts one twice.
export function combinePages(pages: PageTotals[], { firstMonth, monthCount } = { firstMonth: 1, monthCount: 12 }): ReportTotals {
  // Every month of the period, so one without sales shows as zero instead of
  // missing. Numbered from January of the report's year (./period.ts).
  const months = Array.from({ length: monthCount }, (_, i) => ({ month: firstMonth + i, orders: 0, units: 0, cents: 0n }));
  const products = new Map<string, { id: string; units: number; cents: bigint }>();
  const customers = new Map<string, { id: string; orders: number; cents: bigint }>();

  for (const page of pages) {
    for (const m of page.months) {
      const total = months[m.month - firstMonth]!;
      total.orders += m.orders;
      total.units += m.units;
      total.cents += BigInt(m.cents);
    }
    for (const p of page.products) {
      const total = products.get(p.id) ?? { id: p.id, units: 0, cents: 0n };
      products.set(p.id, { id: p.id, units: total.units + p.units, cents: total.cents + BigInt(p.cents) });
    }
    for (const c of page.customers) {
      const total = customers.get(c.id) ?? { id: c.id, orders: 0, cents: 0n };
      customers.set(c.id, { id: c.id, orders: total.orders + c.orders, cents: total.cents + BigInt(c.cents) });
    }
  }

  return {
    orders: months.reduce((n, m) => n + m.orders, 0),
    units: months.reduce((n, m) => n + m.units, 0),
    revenue: fromCents(months.reduce((n, m) => n + m.cents, 0n)),
    customers: customers.size,
    products: products.size,
    months: months.map(({ cents, ...m }) => ({ ...m, revenue: fromCents(cents) })),
    topProducts: [...products.values()].sort(byRevenue).slice(0, TOP).map(({ cents, ...p }) => ({ ...p, revenue: fromCents(cents) })),
    topCustomers: [...customers.values()].sort(byRevenue).slice(0, TOP).map(({ cents, ...c }) => ({ ...c, revenue: fromCents(cents) })),
  };
}
