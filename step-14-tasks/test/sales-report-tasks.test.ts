import { introspectWorkflow, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { copyDemoData } from "../scripts/lib/seed";
import { type Db, withDb } from "../src/db/client";
import type { ReportParams } from "../src/reports/params";
import { END_REASONS } from "../src/reports/steps";
import { userStateFor } from "../src/state/for-user";
import { reportTaskStore } from "../src/tasks/report-tasks";
import { connectNewUser, connectToCompany, type TestUser } from "./auth-helper";
import { mcpHttpRequest, WITH_TASKS } from "./mcp-client";

// generate_sales_report as an MCP task, over /mcp, as a client that knows the
// Tasks extension would use it. test/sales-report-tools.test.ts checks the
// plain tools beside it, and test/sales-report-workflow.test.ts the work.

const YEAR = 2026;
const url = env.OWNER_DATABASE_URL;
let admin: TestUser;
let member: TestUser;
let memberToken: string; // the member, connected to the admin's company
let outsider: TestUser; // the admin of another company
let orgId: string;

// The reply as it is on the wire. `any`: each test reads only the fields it checks.
type Reply = { result?: any; error?: { code: number; message: string; data?: any } };
async function send(token: string, method: string, params: Record<string, unknown>, capabilities: Record<string, unknown> = WITH_TASKS): Promise<Reply> {
  const response = await exports.default.fetch(mcpHttpRequest(method, params, 1, token, capabilities));
  return (await response.json()) as Reply;
}
const generate = (token: string, capabilities?: Record<string, unknown>) => send(token, "tools/call", { name: "generate_sales_report", arguments: { start_month: `${YEAR}-01`, end_month: `${YEAR}-12` } }, capabilities);
const getTask = (token: string, taskId: string, capabilities?: Record<string, unknown>) => send(token, "tasks/get", { taskId }, capabilities);
const NOT_FOUND = { code: -32602, message: "Task not found" };

const SUMMARY = {
  year: YEAR, orders: 3, units: 6, revenue: "600.50", customers: 2, products: 1,
  months: [{ month: 4, orders: 3, units: 6, revenue: "600.50" }],
  top_products: [{ name: "USB-C Cable 1m", units: 6, revenue: "600.50" }],
  top_customers: [{ name: "Ayesha Traders", orders: 2, revenue: "500.50" }],
};
// A report in any state, without a Workflow run.
async function makeReport(userId: string, { state = "running", step = "check-start", reason = null as string | null, summary = false } = {}): Promise<string> {
  return withDb(url, async (db) =>
    (await db.query(
      `INSERT INTO reports (org_id, started_by, year, status, current_step, end_reason, summary, approved_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8) RETURNING report_id::text AS id`,
      [orgId, userId, YEAR, state, step, reason, summary ? JSON.stringify(SUMMARY) : null, state === "published" ? admin.userId : null],
    )).rows[0].id as string,
  );
}
const setReport = (id: string, status: string, reason: string | null) =>
  withDb(url, (db) => db.query("UPDATE reports SET status = $2, end_reason = $3, approved_by = $4, updated_at = now() + interval '1 hour' WHERE report_id = $1", [id, status, reason, status === "published" ? admin.userId : null]));
const statusOf = (id: string) => withDb(url, async (db) => (await db.query("SELECT status FROM reports WHERE report_id = $1", [id])).rows[0].status as string);

beforeAll(async () => {
  [admin, member, outsider] = await Promise.all([connectNewUser("Task Admin"), connectNewUser("Task Member"), connectNewUser("Task Outsider")]);
  orgId = (await env.AUTH_DB.prepare("SELECT organizationId FROM member WHERE userId = ?").bind(admin.userId).first<{ organizationId: string }>())!.organizationId;
  await env.AUTH_DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)")
    .bind(crypto.randomUUID(), orgId, member.userId, new Date().toISOString())
    .run();
  memberToken = await connectToCompany(member, orgId);
  await withDb(url, (db) => copyDemoData(db, orgId));
}, 360_000);

// Each test starts with no reports and no counted writes.
beforeEach(async () => {
  await withDb(url, (db) => db.query("DELETE FROM reports WHERE org_id = $1", [orgId]));
  for (const user of [admin, member]) {
    const object = userStateFor({ orgId, userId: user.userId, role: "admin", tier: "shared", requestId: "test" });
    await runInDurableObject(object, (_object, state) => state.storage.kv.delete("writes"));
  }
});

describe("generate_sales_report for a client with Tasks", () => {
  it("returns a handle at once, and tasks/get follows the run to the finished draft", async () => {
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    const { result: handle } = await generate(memberToken);
    expect(handle).toMatchObject({
      resultType: "task", status: "working", ttlMs: null, pollIntervalMs: 5000,
      taskId: expect.stringMatching(/^[0-9a-f-]{36}$/), createdAt: expect.stringMatching(/Z$/), lastUpdatedAt: expect.stringMatching(/Z$/),
      statusMessage: expect.stringContaining("is being built"),
    });
    expect(handle).not.toHaveProperty("structuredContent");
    const instances = await runs.get();
    expect(instances).toHaveLength(1);

    await instances[0]!.waitForStepResult({ name: "save-report" }); // the run then waits for approval
    const { result: task } = await getTask(memberToken, handle.taskId);
    expect(task).toMatchObject({
      resultType: "complete", status: "completed", taskId: handle.taskId, createdAt: handle.createdAt,
      result: { structuredContent: { run_id: handle.taskId, start_month: "2026-01", end_month: "2026-12", status: "draft", summary: { orders: 169 } } },
    });
    expect(task.result.content[0].text).toMatch(/DRAFT.*approve_report.*get_report_status/s);
  });

  it("gives the same task for the same call while the report is unfinished", async () => {
    const id = await makeReport(member.userId); // its run was never made
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    expect((await generate(memberToken)).result).toMatchObject({ resultType: "task", taskId: id });
    const instances = await runs.get();
    expect(instances).toHaveLength(1); // so this call made it, under the same ID
    await instances[0]!.waitForStepResult({ name: "save-report" });
  });

  it("answers directly, without a task, when the draft already waits for approval", async () => {
    const id = await makeReport(member.userId, { state: "awaiting_approval", summary: true });
    const { result } = await generate(memberToken);
    expect(result.resultType).not.toBe("task");
    expect(result).toMatchObject({ structuredContent: { run_id: id, status: "draft", already_started: true } });
    expect(result.content[0].text).toMatch(/waiting for an admin's approval/);
  });
});

describe("generate_sales_report for a client without Tasks", () => {
  it("returns a run ID for get_report_status, never a task", async () => {
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    const { result } = await generate(memberToken, {});
    expect(result.resultType).not.toBe("task");
    expect(result).not.toHaveProperty("taskId");
    expect(result.structuredContent).toMatchObject({ start_month: "2026-01", status: "running", already_started: false });
    expect(result.content[0].text).toMatch(/get_report_status/);
    await (await runs.get())[0]!.waitForStepResult({ name: "save-report" });
    const shown = await send(memberToken, "tools/call", { name: "get_report_status", arguments: { run_id: result.structuredContent.run_id } }, {});
    expect(shown.result.structuredContent).toMatchObject({ status: "awaiting_approval" });
  });

  it("is refused tasks/get with the missing capability named", async () => {
    const id = await makeReport(member.userId);
    const { error } = await getTask(memberToken, id, {});
    expect(error).toMatchObject({ code: -32021, data: { requiredCapabilities: WITH_TASKS } });
  });
});

describe("tasks/get", () => {
  it("shows the current step while the report is being built", async () => {
    const id = await makeReport(member.userId, { step: "load-page-3" });
    expect((await getTask(memberToken, id)).result).toMatchObject({ status: "working", statusMessage: expect.stringContaining("reading the year's orders, page 3") });
  });

  it("gives the same result whatever happens to the draft afterwards", async () => {
    const id = await makeReport(member.userId, { state: "awaiting_approval", summary: true });
    const first = (await getTask(memberToken, id)).result;
    expect(first.status).toBe("completed");
    for (const [status, reason] of [["published", null], ["refused", END_REASONS.approverNotAdmin], ["expired", END_REASONS.notApprovedInTime], ["failed", END_REASONS.keptFailing]] as const) {
      await setReport(id, status, reason);
      const later = (await getTask(memberToken, id)).result;
      expect(later.status, status).toBe("completed");
      expect(later.result, status).toEqual(first.result);
    }
  });

  it("calls a breakdown failed, and an answer like 'no orders' a finished task with an error result", async () => {
    const broken = await makeReport(member.userId, { state: "failed", reason: END_REASONS.keptFailing });
    expect((await getTask(memberToken, broken)).result).toMatchObject({ status: "failed", error: { code: -32603, message: END_REASONS.keptFailing } });
    for (const [state, reason] of [["failed", END_REASONS.noOrders], ["refused", END_REASONS.notAMember]] as const) {
      const id = await makeReport(member.userId, { state, reason });
      const { result: task } = await getTask(memberToken, id);
      expect(task).toMatchObject({ status: "completed", result: { isError: true } });
      expect(task.result.content[0].text).toContain(reason);
    }
  });

  it("records a run that broke off as failed, and the next start makes a new task", async () => {
    const id = await makeReport(member.userId);
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    // Params the Workflow refuses, so it stops before it can write to Neon.
    await env.SALES_REPORTS.create({ id, params: { v: 1 } as unknown as ReportParams });
    await (await runs.get())[0]!.waitForStatus("errored");

    const reply = await getTask(memberToken, id);
    expect(reply.result).toMatchObject({ status: "failed", error: { message: END_REASONS.brokeOff } });
    expect(JSON.stringify(reply)).not.toContain("wrong shape");
    expect(await statusOf(id)).toBe("failed");

    const next = (await generate(memberToken)).result;
    expect(next.resultType).toBe("task");
    expect(next.taskId).not.toBe(id);
    expect((await getTask(memberToken, id)).result.status).toBe("failed"); // for good
    await (await runs.get()).at(-1)!.waitForStepResult({ name: "save-report" });
  });

  it("start_sales_report doesn't restart a run that broke off either", async () => {
    const id = await makeReport(member.userId);
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    await env.SALES_REPORTS.create({ id, params: { v: 1 } as unknown as ReportParams });
    await (await runs.get())[0]!.waitForStatus("errored");
    const { result } = await send(memberToken, "tools/call", { name: "start_sales_report", arguments: { year: YEAR } }, {});
    expect(result.structuredContent).toMatchObject({ status: "running", already_started: false });
    expect(result.structuredContent.run_id).not.toBe(id);
    expect(await statusOf(id)).toBe("failed");
    await (await runs.get()).at(-1)!.waitForStepResult({ name: "save-report" });
  });
});

describe("whose task it is", () => {
  it("gives one and the same answer for every task that isn't the caller's own", async () => {
    const mine = await makeReport(member.userId);
    const colleagues = await makeReport(admin.userId, { state: "published", summary: true });
    expect((await getTask(memberToken, mine)).result.status).toBe("working");
    for (const [who, token, id] of [
      ["another company", outsider.token, mine],
      ["an admin, for a colleague's", admin.token, mine],
      ["a member, for a published one", memberToken, colleagues],
      ["a made-up ID", memberToken, crypto.randomUUID()],
      ["a malformed ID", memberToken, "not-a-uuid"],
    ] as const) {
      expect((await getTask(token, id)).error, who).toEqual(NOT_FOUND);
      expect((await send(token, "tasks/cancel", { taskId: id })).error, who).toEqual(NOT_FOUND);
      expect((await send(token, "tasks/update", { taskId: id, inputResponses: {} })).error, who).toEqual(NOT_FOUND);
    }
    expect((await send(memberToken, "tasks/cancel", { taskId: mine })).result).toMatchObject({ resultType: "complete" });
  });

  it("asks Cloudflare nothing before Neon has found the caller's own row", async () => {
    const get = vi.fn();
    const empty = (async (work: (client: unknown) => unknown) => work({ query: async () => ({ rows: [] }) })) as unknown as Db;
    const store = reportTaskStore(empty, { get }, { orgId: "acme", userId: "u1", role: "admin", tier: "shared", requestId: "r1" });
    expect(await store.get(crypto.randomUUID())).toBeUndefined();
    expect(await store.cancel(crypto.randomUUID())).toBe(false);
    expect(get).not.toHaveBeenCalled();
  });

  it("says 'try again' when the database is down, never 'Task not found'", async () => {
    const down = (() => Promise.reject(new Error("simulated outage"))) as unknown as Db;
    const store = reportTaskStore(down, { get: vi.fn() }, { orgId: "acme", userId: "u1", role: "admin", tier: "shared", requestId: "r1" });
    await expect(store.get(crypto.randomUUID())).rejects.toMatchObject({ code: -32603, message: expect.stringMatching(/try the same request again/) });
    await expect(store.get(crypto.randomUUID())).rejects.not.toThrow(/simulated outage/);
  });

  // Last: it takes the member out of the company.
  it("stops answering a member who was removed", async () => {
    const id = await makeReport(member.userId, { state: "awaiting_approval", summary: true });
    await env.AUTH_DB.prepare("DELETE FROM member WHERE userId = ? AND organizationId = ?").bind(member.userId, orgId).run();
    const response = await exports.default.fetch(mcpHttpRequest("tasks/get", { taskId: id }, 1, memberToken, WITH_TASKS));
    expect(response.status).toBe(403);
    expect(await response.text()).not.toContain("Ayesha Traders");
  });
});
