import { introspectWorkflowInstance } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { copyDemoData } from "../scripts/lib/seed";
import { forTenant, withDb } from "../src/db/client";
import type { ReportParams, ReportRun } from "../src/reports/params";
import { checkStart, END_REASONS, loadPage, saveReport } from "../src/reports/steps";
import { combinePages, type PageTotals, type ReportTotals } from "../src/reports/totals";
import { QUESTIONS } from "../src/sales/questions";

// The generate_sales_report Workflow, on this run's throwaway Neon branch. Some
// tests run the whole Workflow; the others call one step's function directly,
// because that is the way to run a step twice or to change something between
// two steps. Pages hold 50 orders here (vitest.config.ts), so the demo
// company's 169 orders of 2026 make four.

const YEAR = 2026;
const PAGES = 4;
const shared = env.OWNER_DATABASE_URL;
const dedicated = env.OWNER_DEDICATED_DATABASE_URL;
let org: string; // on the shared tier; its orders never change
let bigOrg: string; // on the dedicated tier

async function addCompany(): Promise<string> {
  const id = crypto.randomUUID();
  await env.AUTH_DB.prepare("INSERT INTO organization (id, name, slug, createdAt) VALUES (?, 'Report Test', ?, ?)").bind(id, id, new Date().toISOString()).run();
  return id;
}
async function addMember(orgId: string): Promise<string> {
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  await env.AUTH_DB.batch([
    env.AUTH_DB.prepare("INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, 'Reporter', ?, 1, ?, ?)").bind(id, `${id}@example.com`, now, now),
    env.AUTH_DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)").bind(crypto.randomUUID(), orgId, id, now),
  ]);
  return id;
}
const removeMember = (userId: string) => env.AUTH_DB.prepare("DELETE FROM member WHERE userId = ?").bind(userId).run();

// A recorded report, as the tool that starts one will leave it. Each has its
// own starter, because a person may have one unfinished report a year.
async function newReport(orgId: string, { ownerUrl = shared, year = YEAR } = {}): Promise<ReportRun> {
  const userId = await addMember(orgId);
  const reportId = await withDb(ownerUrl, async (db) =>
    (await db.query("INSERT INTO reports (org_id, started_by, year) VALUES ($1, $2, $3) RETURNING report_id::text", [orgId, userId, year])).rows[0].report_id as string,
  );
  return { v: 1, tenant: { orgId, userId, requestId: "test-request" }, year, reportId };
}
const paramsOf = ({ reportId: _, ...params }: ReportRun): ReportParams => params;
const start = (run: ReportRun) => env.SALES_REPORTS.create({ id: run.reportId, params: paramsOf(run) });

interface Row {
  status: string;
  current_step: string;
  end_reason: string | null;
  updated: string;
  summary: null | {
    orders: number; units: number; revenue: string; customers: number;
    months: { month: number; orders: number; revenue: string }[];
    top_products: { name: string; units: number; revenue: string }[];
    top_customers: { name: string; orders: number; revenue: string }[];
  };
}
const rowOf = (reportId: string, ownerUrl = shared) =>
  withDb(ownerUrl, async (db) => (await db.query("SELECT status, current_step, end_reason, summary, updated_at::text AS updated FROM reports WHERE report_id = $1", [reportId])).rows[0] as Row);

// Every page of a run, by calling the steps ourselves.
async function loadAll(run: ReportRun, upTo: string): Promise<PageTotals[]> {
  const pages: PageTotals[] = [];
  for (let page = 1, after = "0", more = true; more; page++) {
    const loaded = await loadPage(env, run, { page, after, upTo });
    if (loaded.stopped !== null) throw new Error(`stopped: ${loaded.stopped}`);
    pages.push(loaded.totals);
    ({ after, more } = loaded);
  }
  return pages;
}
async function begin(run: ReportRun): Promise<string> {
  const started = await checkStart(env, run);
  if (started.stopped !== null) throw new Error(`stopped: ${started.stopped}`);
  return started.upToOrderId;
}

// The same year from the ten reviewed queries (src/sales/questions.ts), which
// know nothing about pages.
async function expectReviewedNumbers(summary: Row["summary"]): Promise<void> {
  const ask = (name: keyof typeof QUESTIONS, limit: number) =>
    withDb(shared, async (db) => (await db.query(QUESTIONS[name].sql, [org, `${YEAR}-01-01`, `${YEAR}-12-31`, limit])).rows);
  const [total] = await ask("sales_summary", 1);
  expect(summary).toMatchObject({ orders: total.orders, units: total.units, customers: total.customers });
  expect(Number(summary!.revenue)).toBe(total.revenue);
  expect(summary!.months).toHaveLength(12);
  expect(summary!.months.filter((m) => m.orders > 0).map((m) => [`${YEAR}-${String(m.month).padStart(2, "0")}`, m.orders, Number(m.revenue)]))
    .toEqual((await ask("monthly_revenue", 12)).map((r) => [r.month, r.orders, r.revenue]));
  expect(summary!.top_products.map((p) => [p.name, p.units, Number(p.revenue)])).toEqual((await ask("top_products", 10)).map((r) => [r.product, r.units, r.revenue]));
  expect(summary!.top_customers.map((c) => [c.name, c.orders, Number(c.revenue)])).toEqual((await ask("best_customers", 10)).map((r) => [r.customer, r.orders, r.revenue]));
}

beforeAll(async () => {
  [org, bigOrg] = await Promise.all([addCompany(), addCompany()]);
  await withDb(shared, async (db) => {
    await copyDemoData(db, org);
    await db.query("INSERT INTO tenants (org_id, tier, db_binding) VALUES ($1, 'dedicated', 'HYPERDRIVE_DEDICATED_1')", [bigOrg]);
  });
  await withDb(dedicated, (db) => copyDemoData(db, bigOrg));
}, 360_000);

describe("the whole Workflow", () => {
  it("reads the year in pages and saves the same numbers as the reviewed queries", async () => {
    const run = await newReport(org);
    await using instance = await introspectWorkflowInstance(env.SALES_REPORTS, run.reportId);
    await start(run);
    expect(await instance.waitForStepResult({ name: `load-page-${PAGES}` })).toMatchObject({ more: false });
    // The run then waits for approval (test/sales-report-approval.test.ts).
    expect(await instance.waitForStepResult({ name: "save-report" })).toEqual({ status: "awaiting_approval" });

    const row = await rowOf(run.reportId);
    expect(row).toMatchObject({ status: "awaiting_approval", end_reason: null });
    await expectReviewedNumbers(row.summary);
  });

  it("tries a failed page again, and counts nothing twice", async () => {
    const run = await newReport(org);
    await using instance = await introspectWorkflowInstance(env.SALES_REPORTS, run.reportId);
    await instance.modify(async (m) => {
      await m.disableRetryDelays();
      await m.mockStepError({ name: "load-page-2" }, new Error("simulated Neon outage"), 1);
    });
    await start(run);
    await instance.waitForStepResult({ name: "save-report" });
    await expectReviewedNumbers((await rowOf(run.reportId)).summary);
  });

  it("records a fixed reason when a step keeps failing, never the error's own words", async () => {
    const run = await newReport(org);
    await using instance = await introspectWorkflowInstance(env.SALES_REPORTS, run.reportId);
    await instance.modify(async (m) => {
      await m.disableRetryDelays();
      await m.mockStepError({ name: "load-page-1" }, new Error("password authentication failed for secret-host"));
    });
    await start(run);
    await instance.waitForStatus("errored");
    expect(await rowOf(run.reportId)).toMatchObject({ status: "failed", end_reason: END_REASONS.keptFailing, summary: null });
  });

  it("refuses params of the wrong shape, such as ones that bring a role", async () => {
    const run = await newReport(org);
    await using instance = await introspectWorkflowInstance(env.SALES_REPORTS, run.reportId);
    const params = { ...paramsOf(run), tenant: { ...run.tenant, role: "admin" } };
    await env.SALES_REPORTS.create({ id: run.reportId, params });
    await instance.waitForStatus("errored");
    expect(await rowOf(run.reportId)).toMatchObject({ status: "running", current_step: "check-start" });
  });
});

describe("running a step twice", () => {
  // Also the dedicated tier: this company's report is in its own database.
  it("covers the same orders and saves the same report, even with a new order in between", async () => {
    const run = await newReport(bigOrg, { ownerUrl: dedicated });
    const upTo = await begin(run);
    const before = combinePages(await loadAll(run, upTo));

    await withDb(dedicated, (db) =>
      db.query(
        `WITH o AS (INSERT INTO orders (org_id, order_no, customer_id, order_date)
                    SELECT org_id, 'SO-9000', customer_id, '2026-01-15' FROM customers WHERE org_id = $1 LIMIT 1 RETURNING order_id)
         INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
         SELECT $1, o.order_id, p.product_id, 1, 999 FROM o, (SELECT product_id FROM products WHERE org_id = $1 LIMIT 1) p`,
        [bigOrg],
      ),
    );
    expect(await begin(run)).toBe(upTo);
    expect(combinePages(await loadAll(run, upTo))).toEqual(before);

    expect(await saveReport(env, run, before)).toEqual({ status: "awaiting_approval" });
    const first = await rowOf(run.reportId, dedicated);
    expect(first.summary).toMatchObject({ orders: before.orders, revenue: before.revenue });
    // The second try gets other totals, to prove that it writes nothing.
    const other: ReportTotals = { ...before, orders: 1, revenue: "1.00" };
    expect(await saveReport(env, run, other)).toEqual({ status: "awaiting_approval" });
    expect(await rowOf(run.reportId, dedicated)).toEqual(first);

    // Nothing of a dedicated company's report is in the shared database.
    expect(await rowOf(run.reportId)).toBeUndefined();
  });
});

describe("who and what a report is for", () => {
  it("stops as refused when the starter was removed before it began, without retrying", async () => {
    const run = await newReport(org);
    await removeMember(run.tenant.userId);
    await using instance = await introspectWorkflowInstance(env.SALES_REPORTS, run.reportId);
    await start(run);
    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toEqual({ status: "refused" });
    expect(await rowOf(run.reportId)).toMatchObject({ status: "refused", end_reason: END_REASONS.notAMember, summary: null });
  });

  it("saves nothing when the starter was removed while the pages were being read", async () => {
    const run = await newReport(org);
    const totals = combinePages(await loadAll(run, await begin(run)));
    await removeMember(run.tenant.userId);
    expect(await saveReport(env, run, totals)).toEqual({ status: "refused" });
    expect(await rowOf(run.reportId)).toMatchObject({ status: "refused", end_reason: END_REASONS.notAMember, summary: null });
  });

  it("finds nothing for another company, or another person in the same company", async () => {
    const theirs = await newReport(org);
    const before = await rowOf(theirs.reportId);
    const otherOrg = await addCompany();
    const strangers: ReportRun[] = [
      { ...theirs, tenant: { ...theirs.tenant, orgId: otherOrg, userId: await addMember(otherOrg) } },
      { ...theirs, tenant: { ...theirs.tenant, orgId: otherOrg } },
      { ...theirs, tenant: { ...theirs.tenant, userId: await addMember(org) } },
    ];
    for (const run of strangers) {
      expect(await checkStart(env, run)).toEqual({ stopped: "not_found" });
      expect(await loadPage(env, run, { page: 1, after: "0", upTo: "999999" })).toEqual({ stopped: "not_found" });
      expect(await saveReport(env, run, combinePages([]))).toEqual({ status: "not_found" });
    }
    expect(await rowOf(theirs.reportId)).toEqual(before);
  });

  it("ends with a clear reason when the year has no orders", async () => {
    const run = await newReport(org, { year: 2001 });
    expect(await checkStart(env, run)).toEqual({ stopped: "failed" });
    expect(await rowOf(run.reportId)).toMatchObject({ status: "failed", end_reason: END_REASONS.noOrders });
  });
});

describe("the reports table", () => {
  it("allows one unfinished report per person and year", async () => {
    const run = await newReport(org);
    await expect(
      withDb(shared, (db) => db.query("INSERT INTO reports (org_id, started_by, year) VALUES ($1, $2, $3)", [org, run.tenant.userId, YEAR])),
    ).rejects.toThrow(/reports_unfinished_key/);
  });

  it("lets the connector neither delete a report nor change whose it is", async () => {
    const asConnector = forTenant(env.HYPERDRIVE.connectionString, org);
    for (const sql of ["DELETE FROM reports", "UPDATE reports SET started_by = 'someone-else'", "UPDATE reports SET year = 2020"]) {
      await expect(asConnector((db) => db.query(sql), { write: true }), sql).rejects.toThrow(/permission denied/);
    }
  });
});

describe("adding up pages", () => {
  it("keeps money exact, and fills in the months without sales", () => {
    const page = (cents: string): PageTotals => ({
      months: [{ month: 3, orders: 1, units: 2, cents }],
      products: [{ id: "7", units: 2, cents }],
      customers: [{ id: "9", orders: 1, cents }],
    });
    // 0.10 + 0.20 is 0.30000000000000004 with ordinary numbers, and the third
    // amount is too large for them to hold exactly.
    const totals = combinePages([page("10"), page("20"), page("9007199254740993")]);
    expect(totals).toMatchObject({ orders: 3, units: 6, revenue: "90071992547410.23", products: 1, customers: 1 });
    expect(totals.topProducts).toEqual([{ id: "7", units: 6, revenue: "90071992547410.23" }]);
    expect(totals.months.filter((m) => m.orders === 0)).toHaveLength(11);
    expect(totals.months[0]).toEqual({ month: 1, orders: 0, units: 0, revenue: "0.00" });
  });
});
