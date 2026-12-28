import { introspectWorkflow, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { copyDemoData } from "../scripts/lib/seed";
import { withDb } from "../src/db/client";
import type { ReportParams } from "../src/reports/params";
import { ensureRun } from "../src/reports/start";
import { END_REASONS } from "../src/reports/steps";
import { userStateFor } from "../src/state/for-user";
import { connectNewUser, connectToCompany, type TestUser } from "./auth-helper";
import { type McpReply, mcpHttpRequest } from "./mcp-client";

// start_sales_report and get_report_status over /mcp, as Claude would call
// them. test/sales-report-workflow.test.ts checks the work itself; here most
// reports are written straight into the state a test needs.

const YEAR = 2026;
const shared = env.OWNER_DATABASE_URL;
const dedicated = env.OWNER_DEDICATED_DATABASE_URL;
let admin: TestUser;
let member: TestUser;
let memberToken: string; // the member, connected to the admin's company
let other: TestUser; // the admin of another company, on the dedicated tier
let orgId: string;
let otherOrg: string;

async function callTool(token: string, name: string, args: Record<string, unknown>): Promise<McpReply> {
  const response = await exports.default.fetch(mcpHttpRequest("tools/call", { name, arguments: args }, 1, token));
  return (await response.json()) as McpReply;
}
const start = (token: string, year = YEAR) => callTool(token, "start_sales_report", { year });
const status = (token: string, runId?: string) => callTool(token, "get_report_status", runId ? { run_id: runId } : {});
const text = (reply: McpReply) => reply.result!.content[0]!.text;
const data = (reply: McpReply) => {
  expect(reply.result?.isError, JSON.stringify(reply)).toBeFalsy();
  return reply.result!.structuredContent as Record<string, any>; // any: each test reads only the fields it checks
};
const companyOf = async (user: TestUser) =>
  (await env.AUTH_DB.prepare("SELECT organizationId FROM member WHERE userId = ?").bind(user.userId).first<{ organizationId: string }>())!.organizationId;

const SUMMARY = {
  year: YEAR, orders: 3, units: 6, revenue: "600.50", customers: 2, products: 7,
  months: [{ month: 2, orders: 1, units: 1, revenue: "100.00" }, { month: 4, orders: 2, units: 5, revenue: "500.50" }],
  top_products: Array.from({ length: 7 }, (_, i) => ({ name: i === 0 ? "P".repeat(200) : `Product ${i}`, units: 1, revenue: `${70 - i}.00` })),
  top_customers: [{ name: "Ayesha Traders", orders: 2, revenue: "500.50" }],
};

// A report in any state, without a Workflow run.
async function makeReport(userId: string, { state = "running", step = "check-start", reason = null as string | null, minutesAgo = 0 } = {}): Promise<string> {
  const hasSummary = state === "awaiting_approval" || state === "published";
  return withDb(shared, async (db) =>
    (await db.query(
      `INSERT INTO reports (org_id, started_by, year, status, current_step, end_reason, summary, approved_by, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, now() - make_interval(mins => $9)) RETURNING report_id::text AS id`,
      [orgId, userId, YEAR, state, step, reason, hasSummary ? JSON.stringify(SUMMARY) : null, state === "published" ? admin.userId : null, minutesAgo],
    )).rows[0].id as string,
  );
}
const reportsOf = (org: string, ownerUrl = shared) =>
  withDb(ownerUrl, async (db) => (await db.query("SELECT report_id::text AS id, started_by, status FROM reports WHERE org_id = $1", [org])).rows as { id: string; started_by: string; status: string }[]);

beforeAll(async () => {
  [admin, member, other] = await Promise.all([connectNewUser("Report Admin"), connectNewUser("Report Member"), connectNewUser("Report Outsider")]);
  [orgId, otherOrg] = await Promise.all([companyOf(admin), companyOf(other)]);
  await env.AUTH_DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)")
    .bind(crypto.randomUUID(), orgId, member.userId, new Date().toISOString())
    .run();
  memberToken = await connectToCompany(member, orgId);
  await withDb(shared, async (db) => {
    await db.query("INSERT INTO tenants (org_id, tier, db_binding) VALUES ($1, 'dedicated', 'HYPERDRIVE_DEDICATED_1')", [otherOrg]);
    await copyDemoData(db, orgId);
  });
  await withDb(dedicated, (db) => copyDemoData(db, otherOrg));
}, 360_000);

// Each test starts with no reports and no counted writes.
beforeEach(async () => {
  await Promise.all([withDb(shared, (db) => db.query("DELETE FROM reports WHERE org_id = $1", [orgId])), withDb(dedicated, (db) => db.query("DELETE FROM reports WHERE org_id = $1", [otherOrg]))]);
  for (const [org, user] of [[orgId, admin], [orgId, member], [otherOrg, other]] as const) {
    const object = userStateFor({ orgId: org, userId: user.userId, role: "admin", tier: "shared", requestId: "test" });
    await runInDurableObject(object, (_object, state) => state.storage.kv.delete("writes"));
  }
});

describe("start_sales_report", () => {
  it("answers with a run ID before the work is done, and the run then saves a draft", async () => {
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    const reply = await start(memberToken);
    const { run_id, ...rest } = data(reply);
    expect(rest).toEqual({ year: YEAR, status: "running", already_started: false });
    expect(text(reply)).toMatch(/isn't ready yet/);

    // The same call again, while it is unfinished: the same run.
    expect(data(await start(memberToken))).toMatchObject({ run_id, already_started: true });
    const instances = await runs.get();
    expect(instances).toHaveLength(1);
    await instances[0]!.waitForStepResult({ name: "save-report" }); // the run then waits for approval
    expect(await reportsOf(orgId)).toEqual([{ id: run_id, started_by: member.userId, status: "awaiting_approval" }]);

    // Once more: the draft is waiting, so still nothing new.
    const waiting = await start(memberToken);
    expect(data(waiting)).toMatchObject({ run_id, status: "awaiting_approval", already_started: true });
    expect(text(waiting)).toMatch(/waiting for an admin's approval/);
    const shown = data(await status(memberToken));
    expect(shown).toMatchObject({ run_id, status: "awaiting_approval", finished: false, summary: { orders: 169 } });
  });

  it("continues a report whose run was never created, under the same ID", async () => {
    const id = await makeReport(admin.userId);
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    expect(data(await start(admin.token))).toMatchObject({ run_id: id, already_started: true });
    const instances = await runs.get();
    expect(instances).toHaveLength(1);
    await instances[0]!.waitForStepResult({ name: "save-report" });
    expect(await reportsOf(orgId)).toEqual([{ id, started_by: admin.userId, status: "awaiting_approval" }]);
  });

  it("saves a dedicated company's report in its own database only", async () => {
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    const { run_id } = data(await start(other.token));
    await (await runs.get())[0]!.waitForStepResult({ name: "save-report" });
    expect(await reportsOf(otherOrg, dedicated)).toEqual([{ id: run_id, started_by: other.userId, status: "awaiting_approval" }]);
    expect(await reportsOf(otherOrg)).toEqual([]);
  });

  it("starts a new report once the last one has ended", async () => {
    const ended = await makeReport(admin.userId, { state: "failed", reason: END_REASONS.keptFailing });
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    const { run_id, already_started } = data(await start(admin.token));
    expect(already_started).toBe(false);
    expect(run_id).not.toBe(ended);
    await (await runs.get())[0]!.waitForStepResult({ name: "save-report" });
  });

  it("refuses a future year", async () => {
    expect((await start(admin.token, new Date().getUTCFullYear() + 1)).result?.isError).toBe(true);
    expect(await reportsOf(orgId)).toEqual([]);
  });
});

describe("ensureRun, with a stand-in for Cloudflare", () => {
  const params: ReportParams = { v: 1, tenant: { orgId: "acme", userId: "u1", requestId: "r1" }, year: YEAR };
  const fake = ({ created = true, state = null as InstanceStatus["status"] | null } = {}) => {
    const restart = vi.fn(async () => {});
    const create = vi.fn(async () => {
      if (!created) throw new Error("simulated refusal");
      return {} as WorkflowInstance;
    });
    const get = vi.fn(async () => {
      if (state === null) throw new Error("not found");
      return { status: async () => ({ status: state }), restart } as unknown as WorkflowInstance;
    });
    return { create, get, restart };
  };

  it("uses the report's ID as the run's, and passes the envelope without a role", async () => {
    const workflow = fake();
    await ensureRun(workflow, "report-1", params);
    expect(workflow.create).toHaveBeenCalledExactlyOnceWith({ id: "report-1", params });
    expect(Object.keys(params.tenant).sort()).toEqual(["orgId", "requestId", "userId"]);
  });

  it("leaves a run that exists alone, but starts a broken one over", async () => {
    for (const [state, restarts] of [["running", 0], ["queued", 0], ["complete", 0], ["errored", 1], ["terminated", 1]] as const) {
      const workflow = fake({ created: false, state });
      await ensureRun(workflow, "report-1", params);
      expect(workflow.restart, state).toHaveBeenCalledTimes(restarts);
    }
  });

  it("fails when the run neither exists nor could be created", async () => {
    await expect(ensureRun(fake({ created: false }), "report-1", params)).rejects.toThrow("simulated refusal");
  });
});

describe("get_report_status", () => {
  it("says so when the user has no report yet", async () => {
    expect(text(await status(admin.token))).toMatch(/hasn't started a sales report/);
  });

  it("shows the current step in plain words", async () => {
    await makeReport(admin.userId, { step: "load-page-3" });
    const reply = await status(admin.token);
    expect(data(reply)).toMatchObject({ status: "running", finished: false, current_step: "reading the year's orders, page 3" });
    expect(data(reply)).not.toHaveProperty("summary");
    expect(text(reply)).toMatch(/don't call this in a loop/);
  });

  it("says how to continue a report that hasn't moved and has no run", async () => {
    await makeReport(admin.userId, { minutesAgo: 11 });
    expect(text(await status(admin.token))).toMatch(/hasn't moved.*start_sales_report again with the same year/);
  });

  it("shows a short summary of a draft, and never calls it final", async () => {
    await makeReport(admin.userId, { state: "awaiting_approval", step: "awaiting-approval" });
    const reply = await status(admin.token);
    const { summary } = data(reply);
    expect(summary).toMatchObject({ revenue: 600.5, orders: 3, best_month: { month: "April", revenue: 500.5 }, top_customers: [{ name: "Ayesha Traders", revenue: 500.5 }] });
    expect(summary.top_products).toHaveLength(5);
    expect(summary.top_products[0].name).toHaveLength(80);
    expect(text(reply)).toMatch(/DRAFT.*isn't published or final/);
  });

  it("gives the reason when a report failed or was refused", async () => {
    for (const [state, reason] of [["failed", END_REASONS.noOrders], ["refused", END_REASONS.notAMember]] as const) {
      const id = await makeReport(admin.userId, { state, reason });
      const reply = await status(admin.token, id);
      expect(data(reply)).toMatchObject({ status: state, finished: true, error: reason });
      expect(text(reply)).toContain(reason);
    }
  });

  it("reports a broken run as failed, without its raw error, and writes nothing", async () => {
    const id = await makeReport(admin.userId);
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    // Params the Workflow refuses, so it stops before it can write to Neon.
    await env.SALES_REPORTS.create({ id, params: { v: 1 } as unknown as ReportParams });
    await (await runs.get())[0]!.waitForStatus("errored");
    const reply = await status(admin.token, id);
    expect(data(reply)).toMatchObject({ status: "failed", finished: true, error: expect.stringMatching(/stopped unexpectedly/) });
    expect(JSON.stringify(reply)).not.toContain("wrong shape");
    expect((await reportsOf(orgId))[0]!.status).toBe("running");
  });

  it("shows a draft to its starter and to admins, and a published report to every member", async () => {
    const byMember = await makeReport(member.userId, { state: "awaiting_approval" });
    expect(data(await status(memberToken, byMember)).run_id).toBe(byMember);
    expect(data(await status(admin.token, byMember)).run_id).toBe(byMember);

    const byAdmin = await makeReport(admin.userId, { state: "awaiting_approval" });
    const published = await makeReport(admin.userId, { state: "published" });
    const madeUp = await status(memberToken, crypto.randomUUID());
    expect(madeUp.result?.isError).toBe(true);
    expect((await status(memberToken, byAdmin)).result).toEqual(madeUp.result);
    expect(data(await status(memberToken, published)).status).toBe("published");
    // Another company's admin sees none of them.
    for (const id of [byMember, byAdmin, published]) expect((await status(other.token, id)).result).toEqual(madeUp.result);
  });
});
