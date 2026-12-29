import { introspectWorkflow, introspectWorkflowInstance, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { copyDemoData } from "../scripts/lib/seed";
import { forTenant, withDb } from "../src/db/client";
import { ANSWER_EVENT, CONFIRM_KEY } from "../src/reports/confirmation";
import type { ReportRun } from "../src/reports/params";
import { periodBetween, periodInWords, periodMonths } from "../src/reports/period";
import { progressInWords } from "../src/reports/present";
import { END_REASONS, loadPage, readAnswer, saveReport } from "../src/reports/steps";
import { combinePages } from "../src/reports/totals";
import { userStateFor } from "../src/state/for-user";
import { reportTaskStore } from "../src/tasks/report-tasks";
import type { TenantContext } from "../src/tenant/context";
import { GIVE_UP_AFTER, MOST_FAILURES, nextCheckIn, RUNNING_EVERY, SLOWEST, WAITING_EVERY } from "../widgets/src/task-status/polling";
import { connectNewUser, connectToCompany, type TestUser } from "./auth-helper";
import { mcpHttpRequest, WITH_TASKS } from "./mcp-client";

// Prompt 4 of step 14: the progress of a report's task, the question about a
// long period, and cancelling. test/sales-report-tasks.test.ts has the rest.

// The demo company's 184 orders run from December 2025 to November 2026.
const LONG = { start_month: "2025-12", end_month: "2026-12" }; // 13 months
const LONG_PERIOD = periodBetween(LONG.start_month, LONG.end_month);
const YEAR_TO_NOV = { start_month: "2025-12", end_month: "2026-11" }; // 12 months
const WITH_FORMS = { ...WITH_TASKS, elicitation: { form: {} } };
const url = env.OWNER_DATABASE_URL;

let admin: TestUser;
let member: TestUser;
let memberToken: string; // the member, connected to the admin's company
let outsider: TestUser; // the admin of another company
let orgId: string;

// The reply as it is on the wire. `any`: each test reads only the fields it checks.
type Reply = { result?: any; error?: { code: number; message: string } };
async function send(token: string, method: string, params: Record<string, unknown>, capabilities: Record<string, unknown> = WITH_FORMS): Promise<Reply> {
  return (await (await exports.default.fetch(mcpHttpRequest(method, params, 1, token, capabilities))).json()) as Reply;
}
const generate = (args: Record<string, unknown>, capabilities?: Record<string, unknown>, token = memberToken) => send(token, "tools/call", { name: "generate_sales_report", arguments: args }, capabilities);
const getTask = async (taskId: string, token = memberToken) => (await send(token, "tasks/get", { taskId })).result;
const answer = (taskId: string, response: unknown, token = memberToken) => send(token, "tasks/update", { taskId, inputResponses: { [CONFIRM_KEY]: response } });
const cancel = (taskId: string, token = memberToken) => send(token, "tasks/cancel", { taskId });
const YES = { action: "accept" as const, content: { confirm: true } };
const NOT_FOUND = { code: -32602, message: "Task not found" };

const rowOf = (id: string) =>
  withDb(url, async (db) => (await db.query("SELECT status, end_reason, answer, answered_by, order_count, orders_read, summary, updated_at::text AS updated FROM reports WHERE report_id = $1", [id])).rows[0]);
const ctxOf = (userId: string): TenantContext => ({ orgId, userId, role: "member", tier: "shared", requestId: "test" });
const runOf = (reportId: string, userId: string): ReportRun => ({ v: 1, tenant: { orgId, userId, requestId: "test" }, ...LONG_PERIOD, reportId });

// A report over the long period, without a Workflow run.
async function makeReport(userId: string, { state = "awaiting_input", step = "awaiting-input", answered = null as string | null, by = userId, minutesAgo = 0 } = {}): Promise<string> {
  return withDb(url, async (db) =>
    (await db.query(
      `INSERT INTO reports (org_id, started_by, year, first_month, month_count, status, current_step, order_count, answer, answered_by, answered_at, updated_at)
       VALUES ($1, $2, 2025, 12, 13, $3, $4, 184, $5::text, CASE WHEN $5::text IS NOT NULL THEN $6::text END, CASE WHEN $5::text IS NOT NULL THEN now() END, now() - make_interval(mins => $7))
       RETURNING report_id::text AS id`,
      [orgId, userId, state, step, answered, by, minutesAgo],
    )).rows[0].id as string,
  );
}
async function addMember(): Promise<string> {
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  await env.AUTH_DB.batch([
    env.AUTH_DB.prepare("INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, 'Person', ?, 1, ?, ?)").bind(id, `${id}@example.com`, now, now),
    env.AUTH_DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)").bind(crypto.randomUUID(), orgId, id, now),
  ]);
  return id;
}
const removeMember = (userId: string) => env.AUTH_DB.prepare("DELETE FROM member WHERE userId = ? AND organizationId = ?").bind(userId, orgId).run();

beforeAll(async () => {
  [admin, member, outsider] = await Promise.all([connectNewUser("Control Admin"), connectNewUser("Control Member"), connectNewUser("Control Outsider")]);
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
    await runInDurableObject(userStateFor({ ...ctxOf(user.userId) }), (_object, state) => state.storage.kv.delete("writes"));
  }
});

describe("the period", () => {
  it("keeps the same month of two years apart, and reads an old report as a calendar year", async () => {
    expect(periodInWords(LONG_PERIOD)).toBe("December 2025 to December 2026");
    expect(periodMonths({ year: 2025, firstMonth: 12, monthCount: 13 })).toEqual(LONG);
    const month = (n: number, cents: string) => ({ month: n, orders: 1, units: 1, cents });
    const { months } = combinePages([{ months: [month(12, "100"), month(24, "900")], products: [], customers: [] }], LONG_PERIOD);
    expect(months).toHaveLength(13);
    expect([months[0], months[12]]).toMatchObject([{ month: 12, revenue: "1.00" }, { month: 24, revenue: "9.00" }]);

    // As step 13 wrote it: only a year. Migration 0015 fills in the rest.
    const row = await withDb(url, async (db) =>
      (await db.query("INSERT INTO reports (org_id, started_by, year) VALUES ($1, $2, 2025) RETURNING first_month, month_count, answer", [orgId, member.userId])).rows[0]);
    expect(row).toEqual({ first_month: 1, month_count: 12, answer: null });
  });

  it("refuses months the wrong way round, in the future, or more than 60", async () => {
    for (const args of [{ start_month: "2026-05", end_month: "2026-04" }, { start_month: "2026-01", end_month: "2099-01" }, { start_month: "2020-01", end_month: "2026-01" }, { start_month: "2026-13", end_month: "2026-13" }]) {
      expect((await generate(args)).result?.isError, JSON.stringify(args)).toBe(true);
    }
    expect((await withDb(url, (db) => db.query("SELECT 1 FROM reports WHERE org_id = $1", [orgId]))).rowCount).toBe(0);
  });
});

describe("progress", () => {
  it("says the step in words, with real numbers once they are known", () => {
    expect(progressInWords({ current_step: "load-page-1", order_count: 4320, orders_read: 0 })).toBe("reading the orders, page 1, 0 of 4,320 orders read");
    expect(progressInWords({ current_step: "load-page-3", order_count: 4320, orders_read: 2000 })).toBe("reading the orders, page 3 of about 5, 2,000 of 4,320 orders read");
    expect(progressInWords({ current_step: "compute-totals", order_count: 4320, orders_read: 4320 })).toBe("adding up the totals and saving the draft");
  });

  it("comes from what the steps saved, and a repeated step counts nothing twice", async () => {
    const id = await makeReport(member.userId, { state: "running", step: "load-page-1", answered: "accepted" });
    const run = runOf(id, member.userId);
    for (let attempt = 0; attempt < 2; attempt++) {
      await loadPage(env, run, { page: 1, after: "0", upTo: "999999999" }); // 50 orders a page in the tests
      expect((await getTask(id)).statusMessage).toContain("page 2 of about 4, 50 of 184 orders read");
    }
  });
});

describe("a period of more than 12 months", () => {
  it("asks with a form that states the size, and goes on to the draft after a yes", async () => {
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    const { result: handle } = await generate({ ...LONG, confirm_large_report: true }); // the flag doesn't skip the form
    expect(handle).toMatchObject({ resultType: "task", status: "working" });
    const [instance] = await runs.get();
    await instance!.waitForStepResult({ name: "check-start" });

    const asked = await getTask(handle.taskId);
    expect(asked.status).toBe("input_required");
    expect(Object.keys(asked.inputRequests)).toEqual([CONFIRM_KEY]);
    expect(asked.inputRequests[CONFIRM_KEY]).toMatchObject({ method: "elicitation/create", params: { mode: "form", requestedSchema: { properties: { confirm: { type: "boolean" } } } } });
    // Clients differ on a required checkbox, so it isn't one.
    expect(asked.inputRequests[CONFIRM_KEY].params.requestedSchema).not.toHaveProperty("required");
    expect(asked.inputRequests[CONFIRM_KEY].params.message).toMatch(/13 months, December 2025 to December 2026, with 184 orders/);

    expect((await answer(handle.taskId, YES)).result).toMatchObject({ resultType: "complete" });
    expect((await getTask(handle.taskId)).status).not.toBe("input_required"); // never the same form again
    await instance!.waitForStepResult({ name: "save-report" });
    const done = await getTask(handle.taskId);
    expect(done).toMatchObject({ status: "completed", result: { structuredContent: { ...LONG, status: "draft", summary: { orders: 184 } } } });
    const { months } = done.result.structuredContent.summary;
    expect(months).toHaveLength(13);
    expect(months[0]).toMatchObject({ month: "2025-12", orders: 15 });
    expect(months.at(-1)).toMatchObject({ month: "2026-12", orders: 0 });
    expect(done.result.content[0].text).toContain("2025-12");
  });

  it("doesn't ask for 12 months, also when they aren't a calendar year", async () => {
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    const { result: handle } = await generate(YEAR_TO_NOV);
    await (await runs.get())[0]!.waitForStepResult({ name: "save-report" });
    expect(await getTask(handle.taskId)).toMatchObject({ status: "completed", result: { structuredContent: { ...YEAR_TO_NOV, summary: { orders: 184 } } } });
  });

  it.each([
    ["no in the form", { action: "accept", content: { confirm: false } }],
    ["the form sent with the box left out", { action: "accept", content: {} }],
    ["the form sent with no content at all", { action: "accept" }],
    ["decline", { action: "decline" }],
    ["a closed form", { action: "cancel" }],
  ])("is cancelled after %s", async (_what, response) => {
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    const { result: handle } = await generate(LONG);
    const [instance] = await runs.get();
    await instance!.waitForStepResult({ name: "check-start" });
    await answer(handle.taskId, response);
    await instance!.waitForStatus("complete");
    expect(await getTask(handle.taskId)).toMatchObject({ status: "cancelled", statusMessage: END_REASONS.declined });
  });

  it("is cancelled when nobody answers in 24 hours", async () => {
    const id = await makeReport(member.userId, { state: "running", step: "check-start" });
    await using instance = await introspectWorkflowInstance(env.SALES_REPORTS, id);
    await instance.modify((m) => m.forceEventTimeout({ name: "wait-for-answer" }));
    const { reportId: _, ...params } = runOf(id, member.userId);
    await env.SALES_REPORTS.create({ id, params });
    await instance.waitForStatus("complete");
    expect(await getTask(id)).toMatchObject({ status: "cancelled", statusMessage: END_REASONS.notAnswered });
  });

  it("uses an answer that was saved although its wake-up got lost", async () => {
    const id = await makeReport(member.userId, { answered: "accepted" });
    expect(await readAnswer(env, runOf(id, member.userId), "timeout")).toEqual({ stopped: null });
    expect((await rowOf(id)).status).toBe("running");
  });

  it("goes back to waiting, and never cancels, when the wait ended for another reason", async () => {
    const id = await makeReport(member.userId);
    expect(await readAnswer(env, runOf(id, member.userId), "error")).toEqual({ stopped: "awaiting_input" });
    expect((await rowOf(id)).status).toBe("awaiting_input");
  });
});

describe("the answer", () => {
  const sender = (sendEvent = vi.fn(async () => {})) => ({ sendEvent, workflow: { get: async () => ({ sendEvent, status: async () => ({ status: "waiting" }) }) as unknown as WorkflowInstance } });
  const storeOf = (userId: string, workflow: { get: () => Promise<WorkflowInstance> }) => reportTaskStore(forTenant(env.HYPERDRIVE.connectionString, orgId), workflow, ctxOf(userId));

  it("counts once: the first wins, a repeat is harmless, and other keys and bad shapes change nothing", async () => {
    const id = await makeReport(member.userId);
    const { sendEvent, workflow } = sender();
    const store = storeOf(member.userId, workflow);
    expect(await store.update(id, { something_else: YES })).toBe(true);
    await expect(store.update(id, { [CONFIRM_KEY]: { action: "accept", content: { confirm: "yes" } } })).rejects.toMatchObject({ code: -32602 });
    expect(await rowOf(id)).toMatchObject({ answer: null });
    expect(sendEvent).not.toHaveBeenCalled();

    await store.update(id, { [CONFIRM_KEY]: YES });
    await store.update(id, { [CONFIRM_KEY]: { action: "decline" } });
    expect(await rowOf(id)).toMatchObject({ answer: "accepted", answered_by: member.userId });
    expect(sendEvent).toHaveBeenCalledWith({ type: ANSWER_EVENT, payload: {} });
    expect(await store.get(id)).toMatchObject({ status: "working" });
  });

  it("asks for a retry when the run couldn't be woken, and the retry wakes it", async () => {
    const id = await makeReport(member.userId);
    const { sendEvent, workflow } = sender(vi.fn(async () => {}).mockRejectedValueOnce(new Error("simulated outage")));
    const store = storeOf(member.userId, workflow);
    await expect(store.update(id, { [CONFIRM_KEY]: YES })).rejects.toMatchObject({ code: -32603, message: expect.stringMatching(/Send the same answer again/) });
    expect(await store.update(id, { [CONFIRM_KEY]: YES })).toBe(true);
    expect(sendEvent).toHaveBeenCalledTimes(2);
  });

  it("is refused from a colleague, an admin and another company, and changes nothing", async () => {
    const [byMember, byAdmin] = [await makeReport(member.userId), await makeReport(admin.userId)];
    const before = [await rowOf(byMember), await rowOf(byAdmin)];
    for (const [who, id, token] of [["an admin", byMember, admin.token], ["another company", byMember, outsider.token], ["a colleague", byAdmin, memberToken]] as const) {
      expect((await answer(id, YES, token)).error, who).toEqual(NOT_FOUND);
      expect((await cancel(id, token)).error, who).toEqual(NOT_FOUND);
    }
    expect([await rowOf(byMember), await rowOf(byAdmin)]).toEqual(before);
  });

  it("doesn't count for someone who was removed while the task waited: the run cancels it", async () => {
    const leaver = await connectNewUser("Leaver");
    await env.AUTH_DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)").bind(crypto.randomUUID(), orgId, leaver.userId, new Date().toISOString()).run();
    const token = await connectToCompany(leaver, orgId);
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    const { result: handle } = await generate(LONG, undefined, token);
    const [instance] = await runs.get();
    await instance!.waitForStepResult({ name: "check-start" });
    expect((await getTask(handle.taskId, token)).status).toBe("input_required");

    // They say yes and are removed before the run reads the answer.
    await withDb(url, (db) => db.query("UPDATE reports SET answer = 'accepted', answered_by = $2, answered_at = now() WHERE report_id = $1", [handle.taskId, leaver.userId]));
    await removeMember(leaver.userId);
    await (await env.SALES_REPORTS.get(handle.taskId)).sendEvent({ type: ANSWER_EVENT, payload: {} });
    await instance!.waitForStatus("complete");
    expect(await rowOf(handle.taskId)).toMatchObject({ status: "cancelled", end_reason: END_REASONS.notAMember, summary: null });

    // And they are refused at the door from now on.
    for (const [method, more] of [["tasks/get", {}], ["tasks/update", { inputResponses: { [CONFIRM_KEY]: YES } }], ["tasks/cancel", {}]] as const) {
      const response = await exports.default.fetch(mcpHttpRequest(method, { taskId: handle.taskId, ...more }, 1, token, WITH_FORMS));
      expect(response.status, method).toBe(403);
    }
  });

  it("is checked again by the step: a removed starter without an answer, and an answer that isn't theirs", async () => {
    const gone = await addMember();
    const waiting = await makeReport(gone);
    await removeMember(gone);
    expect(await readAnswer(env, runOf(waiting, gone), "timeout")).toEqual({ stopped: "cancelled" });
    expect((await rowOf(waiting)).end_reason).toBe(END_REASONS.notAMember);

    const forged = await makeReport(member.userId, { answered: "accepted", by: admin.userId });
    expect(await readAnswer(env, runOf(forged, member.userId), "event")).toEqual({ stopped: "cancelled" });
    expect((await rowOf(forged)).end_reason).toBe(END_REASONS.answerNotTheirs);
  });
});

describe("tasks/cancel", () => {
  it("terminates the Workflow run, and a late step can't bring the report back", async () => {
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    const { result: handle } = await generate(LONG);
    const [instance] = await runs.get();
    await instance!.waitForStepResult({ name: "check-start" }); // so it surely waits
    expect((await cancel(handle.taskId)).result).toMatchObject({ resultType: "complete" });
    await instance!.waitForStatus("terminated");
    expect(await getTask(handle.taskId)).toMatchObject({ status: "cancelled", statusMessage: END_REASONS.cancelledByUser });

    const run = runOf(handle.taskId, member.userId);
    expect(await loadPage(env, run, { page: 1, after: "0", upTo: "999999999" })).toEqual({ stopped: "cancelled" });
    expect(await saveReport(env, run, combinePages([], LONG_PERIOD))).toEqual({ status: "cancelled" });
    expect((await cancel(handle.taskId)).result).toMatchObject({ resultType: "complete" }); // twice is fine
    expect(await rowOf(handle.taskId)).toMatchObject({ status: "cancelled", summary: null });

    // A cancelled report doesn't block a new one for the same months.
    const next = (await generate(LONG)).result;
    expect(next.taskId).not.toBe(handle.taskId);
    await (await runs.get()).at(-1)!.waitForStepResult({ name: "check-start" });
    expect((await getTask(handle.taskId)).status).toBe("cancelled");
  });

  it("terminates a run in the middle of its work, not only one that waits", async () => {
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    // Reading the orders keeps failing, so the run stays between two tries.
    await runs.modifyAll(async (m) => {
      await m.mockStepError({ name: "load-page-1" }, new Error("simulated Neon outage"));
    });
    const { result: handle } = await generate(YEAR_TO_NOV);
    const [instance] = await runs.get();
    await instance!.waitForStepResult({ name: "check-start" });
    expect((await getTask(handle.taskId)).status).toBe("working");
    expect((await cancel(handle.taskId)).result).toMatchObject({ resultType: "complete" });
    await instance!.waitForStatus("terminated");
    expect(await rowOf(handle.taskId)).toMatchObject({ status: "cancelled", end_reason: END_REASONS.cancelledByUser, summary: null });
  });

  it("from another company is refused like a made-up ID, and the real run goes on", async () => {
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    const { result: handle } = await generate(LONG);
    const [instance] = await runs.get();
    await instance!.waitForStepResult({ name: "check-start" });
    const before = await rowOf(handle.taskId);
    for (const taskId of [handle.taskId, crypto.randomUUID()]) {
      expect((await send(outsider.token, "tasks/get", { taskId })).error).toEqual(NOT_FOUND);
      expect((await answer(taskId, YES, outsider.token)).error).toEqual(NOT_FOUND);
      expect((await cancel(taskId, outsider.token)).error).toEqual(NOT_FOUND);
    }
    expect(await rowOf(handle.taskId)).toEqual(before);
    // The run wasn't stopped or woken: its owner can still answer, and gets the report.
    expect((await getTask(handle.taskId)).status).toBe("input_required");
    expect((await answer(handle.taskId, YES)).error).toBeUndefined();
    await instance!.waitForStepResult({ name: "save-report" });
    expect((await getTask(handle.taskId)).status).toBe("completed");
  });

  it("changes nothing once the draft is saved, and leaves the run that waits for approval alone", async () => {
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    const { result: handle } = await generate(YEAR_TO_NOV);
    await (await runs.get())[0]!.waitForStepResult({ name: "save-report" });
    const before = await rowOf(handle.taskId);
    expect((await cancel(handle.taskId)).result).toMatchObject({ resultType: "complete" });
    expect(await rowOf(handle.taskId)).toEqual(before);
    expect((await (await env.SALES_REPORTS.get(handle.taskId)).status()).status).not.toBe("terminated");
    expect((await getTask(handle.taskId)).status).toBe("completed");
  });

  it("still cancels when the run can't be terminated, and tries again next time", async () => {
    const id = await makeReport(member.userId);
    const terminate = vi.fn(async () => {}).mockRejectedValueOnce(new Error("simulated outage"));
    const workflow = { get: async () => ({ status: async () => ({ status: "waiting" }), terminate }) as unknown as WorkflowInstance };
    const store = reportTaskStore(forTenant(env.HYPERDRIVE.connectionString, orgId), workflow, ctxOf(member.userId));
    expect(await store.cancel(id)).toBe(true);
    expect((await rowOf(id)).status).toBe("cancelled");
    expect(await store.cancel(id)).toBe(true);
    expect(terminate).toHaveBeenCalledTimes(2);
  });
});

describe("a client that can't show the form", () => {
  it.each([["no Tasks", {}], ["Tasks but no forms", WITH_TASKS], ["Tasks and only links", { ...WITH_TASKS, elicitation: { url: {} } }]])("with %s is asked in words, and nothing starts until the user agrees", async (_what, capabilities) => {
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    const { result } = await generate(LONG, capabilities);
    expect(result.structuredContent).toEqual({ ...LONG, status: "needs_confirmation", orders: 184 });
    expect(result.content[0].text).toMatch(/Nothing was started.*184 orders.*ask the user.*confirm_large_report: true/);
    expect(await runs.get()).toHaveLength(0);

    const { result: started } = await generate({ ...LONG, confirm_large_report: true }, capabilities);
    const [instance] = await runs.get();
    await instance!.waitForStepResult({ name: "save-report" }); // without a wait for an answer
    expect(await getTask(started.taskId ?? started.structuredContent.run_id)).toMatchObject({ status: "completed" });
  });
});

describe("the plain tools and the new statuses", () => {
  const plain = async (token: string, name: string, run_id: string) => (await send(token, "tools/call", { name, arguments: { run_id } }, {})).result;

  it("get_report_status shows a waiting and a cancelled report", async () => {
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    const { result: handle } = await generate(LONG);
    await (await runs.get())[0]!.waitForStepResult({ name: "check-start" });
    const waiting = await plain(memberToken, "get_report_status", handle.taskId);
    expect(waiting.structuredContent).toMatchObject({ ...LONG, status: "awaiting_input", finished: false });
    expect(waiting.content[0].text).toMatch(/184 orders.*waits for the person who started it/);
    await cancel(handle.taskId);
    expect((await plain(memberToken, "get_report_status", handle.taskId)).structuredContent).toMatchObject({ status: "cancelled", finished: true, error: END_REASONS.cancelledByUser });
  });

  // What the TaskStatus widget draws (prompt 5).
  it("get_report_status gives real numbers for progress, and none before the orders are counted", async () => {
    const id = await makeReport(member.userId, { state: "running", step: "load-page-1", answered: "accepted" });
    await loadPage(env, runOf(id, member.userId), { page: 1, after: "0", upTo: "999999999" });
    const show = async () => (await plain(memberToken, "get_report_status", id)).structuredContent;
    expect(await show()).toMatchObject({ period: "December 2025 to December 2026", status: "running", progress: { orders_read: 50, orders_total: 184 } });
    await withDb(url, (db) => db.query("UPDATE reports SET order_count = NULL WHERE report_id = $1", [id]));
    expect(await show()).not.toHaveProperty("progress");
    await cancel(id);
    expect(await show()).not.toHaveProperty("progress");
    // Another company's widget gets no more than its model does.
    expect((await plain(outsider.token, "get_report_status", id)).isError).toBe(true);
  });

  it("approve_report refuses both", async () => {
    const id = await makeReport(member.userId);
    for (const pattern of [/no draft to approve/, /can't be approved any more/]) {
      const refused = await plain(admin.token, "approve_report", id);
      expect(refused.isError).toBe(true);
      expect(refused.content[0].text).toMatch(pattern);
      await withDb(url, (db) => db.query("UPDATE reports SET status = 'cancelled', end_reason = 'test' WHERE report_id = $1", [id]));
    }
  });

  it("the connector may not change a report's period", async () => {
    const asConnector = forTenant(env.HYPERDRIVE.connectionString, orgId);
    await expect(asConnector((db) => db.query("UPDATE reports SET month_count = 60"), { write: true })).rejects.toThrow(/permission denied/);
  });
});

describe("when the TaskStatus widget asks again", () => {
  const ask = (status: Parameters<typeof nextCheckIn>[0]["status"], failures = 0, watchedMs = 0) => nextCheckIn({ status, failures, watchedMs });

  it("asks often while the report is built, and less often while it waits for an answer", () => {
    expect(ask("running")).toBe(RUNNING_EVERY);
    expect(ask("awaiting_input")).toBe(WAITING_EVERY);
  });

  it("stops when nothing more will change soon", () => {
    for (const status of ["awaiting_approval", "published", "refused", "expired", "failed", "cancelled"] as const) expect(ask(status), status).toBeNull();
  });

  it("slows down after errors, and gives up after too many or after a long time", () => {
    expect([1, 2, 3, 4].map((n) => ask("running", n))).toEqual([2 * RUNNING_EVERY, 4 * RUNNING_EVERY, 8 * RUNNING_EVERY, SLOWEST]);
    expect(ask("running", MOST_FAILURES)).toBeNull();
    expect(ask("running", 0, GIVE_UP_AFTER - 1)).toBe(RUNNING_EVERY);
    expect(ask("running", 0, GIVE_UP_AFTER)).toBeNull();
  });
});
