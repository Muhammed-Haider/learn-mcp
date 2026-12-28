import { introspectWorkflowInstance, runInDurableObject } from "cloudflare:test";
import { env, exports, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { copyDemoData } from "../scripts/lib/seed";
import { withDb } from "../src/db/client";
import { APPROVAL_EVENT, isTimeout } from "../src/reports/approval";
import type { ReportParams, ReportRun } from "../src/reports/params";
import { END_REASONS, publishReport } from "../src/reports/steps";
import { GenerateSalesReport } from "../src/reports/workflow";
import { userStateFor } from "../src/state/for-user";
import { connectNewUser, connectToCompany, type TestUser } from "./auth-helper";
import { type McpReply, mcpHttpRequest } from "./mcp-client";

// Approval and publishing (step 13). Most tests begin with a draft that is
// already saved: a run started for it goes straight to the wait, so they don't
// read a year of orders each time.

const YEAR = 2026;
const shared = env.OWNER_DATABASE_URL;
const dedicated = env.OWNER_DEDICATED_DATABASE_URL;
let admin: TestUser;
let memberToken: string;
let other: TestUser; // the admin of another company, on the dedicated tier
let orgId: string;
let otherOrg: string;

const SUMMARY = {
  year: YEAR, orders: 1, units: 1, revenue: "100.00", customers: 1, products: 1, months: [{ month: 2, orders: 1, units: 1, revenue: "100.00" }],
  top_products: [{ name: "Cable", units: 1, revenue: "100.00" }], top_customers: [{ name: "Ayesha Traders", orders: 1, revenue: "100.00" }],
};

async function callTool(token: string, name: string, args: Record<string, unknown>): Promise<McpReply> {
  const response = await exports.default.fetch(mcpHttpRequest("tools/call", { name, arguments: args }, 1, token));
  return (await response.json()) as McpReply;
}
const approve = (token: string, runId: string) => callTool(token, "approve_report", { run_id: runId });
const text = (reply: McpReply) => reply.result!.content[0]!.text;
const companyOf = async (user: TestUser) =>
  (await env.AUTH_DB.prepare("SELECT organizationId FROM member WHERE userId = ?").bind(user.userId).first<{ organizationId: string }>())!.organizationId;

// A person of the company with this role, without a sign-in.
async function addPerson(role: "admin" | "member"): Promise<string> {
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  await env.AUTH_DB.batch([
    env.AUTH_DB.prepare("INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, 'Person', ?, 1, ?, ?)").bind(id, `${id}@example.com`, now, now),
    env.AUTH_DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)").bind(crypto.randomUUID(), orgId, id, role, now),
  ]);
  return id;
}
const demote = (userId: string) => env.AUTH_DB.prepare("UPDATE member SET role = 'member' WHERE userId = ?").bind(userId).run();
const remove = (userId: string) => env.AUTH_DB.prepare("DELETE FROM member WHERE userId = ?").bind(userId).run();

// A report in the state given, and what its run is started with. Each has its
// own starter, because a person may have one unfinished report a year.
async function newReport(state = "awaiting_approval", { starter = "", org = orgId, ownerUrl = shared, reason = null as string | null } = {}): Promise<ReportRun> {
  const userId = starter || (await addPerson("member"));
  const reportId = await withDb(ownerUrl, async (db) =>
    (await db.query(
      `INSERT INTO reports (org_id, started_by, year, status, current_step, summary, end_reason, approved_by)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8) RETURNING report_id::text AS id`,
      [org, userId, YEAR, state, state === "running" ? "check-start" : "awaiting-approval", state === "running" ? null : JSON.stringify(SUMMARY), reason, state === "published" ? "someone" : null],
    )).rows[0].id as string,
  );
  return { v: 1, tenant: { orgId: org, userId, requestId: "test-request" }, year: YEAR, reportId };
}
const start = ({ reportId, ...params }: ReportRun) => env.SALES_REPORTS.create({ id: reportId, params });
// The event approve_report sends, for a person it accepted as an admin.
const sendApproval = async (run: ReportRun, approverId: string) =>
  (await env.SALES_REPORTS.get(run.reportId)).sendEvent({ type: APPROVAL_EVENT, payload: { approverId, requestId: "test-approval" } });
const rowOf = (reportId: string, ownerUrl = shared) =>
  withDb(ownerUrl, async (db) => (await db.query("SELECT status, current_step, end_reason, approved_by, updated_at::text AS updated FROM reports WHERE report_id = $1", [reportId])).rows[0]);

beforeAll(async () => {
  let member: TestUser;
  [admin, member, other] = await Promise.all([connectNewUser("Approval Admin"), connectNewUser("Approval Member"), connectNewUser("Approval Outsider")]);
  [orgId, otherOrg] = await Promise.all([companyOf(admin), companyOf(other)]);
  await env.AUTH_DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)")
    .bind(crypto.randomUUID(), orgId, member.userId, new Date().toISOString())
    .run();
  memberToken = await connectToCompany(member, orgId);
  await withDb(shared, async (db) => {
    await db.query("INSERT INTO tenants (org_id, tier, db_binding) VALUES ($1, 'dedicated', 'HYPERDRIVE_DEDICATED_1')", [otherOrg]);
    await copyDemoData(db, orgId);
  });
}, 360_000);
beforeEach(async () => {
  for (const [org, user] of [[orgId, admin], [otherOrg, other]] as const) {
    const object = userStateFor({ orgId: org, userId: user.userId, role: "admin", tier: "shared", requestId: "test" });
    await runInDurableObject(object, (_object, state) => state.storage.kv.delete("writes"));
  }
});

describe("approve_report", () => {
  it("publishes a waiting draft for every member, and approving again changes nothing", async () => {
    const run = await newReport();
    await using instance = await introspectWorkflowInstance(env.SALES_REPORTS, run.reportId);
    await start(run);
    const reply = await approve(admin.token, run.reportId);
    expect(reply.result?.structuredContent, JSON.stringify(reply)).toEqual({ run_id: run.reportId, year: YEAR, status: "approval_sent" });
    expect(text(reply)).toMatch(/isn't published yet/);
    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toEqual({ status: "published" });
    const published = await rowOf(run.reportId);
    expect(published).toMatchObject({ status: "published", current_step: "published", approved_by: admin.userId, end_reason: null });

    // A member who neither started nor approved it can read it now.
    const shown = await callTool(memberToken, "get_report_status", { run_id: run.reportId });
    expect(shown.result?.structuredContent).toMatchObject({ status: "published", finished: true, current_step: "published", published_at: expect.stringMatching(/^\d{4}-\d\d-\d\dT/) });

    const again = await approve(admin.token, run.reportId);
    expect(again.result?.structuredContent).toMatchObject({ status: "published" });
    expect(text(again)).toMatch(/already published/);
    expect(await rowOf(run.reportId)).toEqual(published);
  });

  it("starts the run again when it is gone, and still publishes for the starter", async () => {
    const run = await newReport(); // no Workflow run exists for it
    await using instance = await introspectWorkflowInstance(env.SALES_REPORTS, run.reportId);
    expect((await approve(admin.token, run.reportId)).result?.isError).toBeFalsy();
    await instance.waitForStatus("complete");
    expect(await rowOf(run.reportId)).toMatchObject({ status: "published", approved_by: admin.userId });
  });

  it("lets an admin approve their own report, in a dedicated company's own database", async () => {
    const run = await newReport("awaiting_approval", { starter: other.userId, org: otherOrg, ownerUrl: dedicated });
    await using instance = await introspectWorkflowInstance(env.SALES_REPORTS, run.reportId);
    await start(run);
    expect((await approve(other.token, run.reportId)).result?.isError).toBeFalsy();
    await instance.waitForStatus("complete");
    expect(await rowOf(run.reportId, dedicated)).toMatchObject({ status: "published", approved_by: other.userId });
    expect(await rowOf(run.reportId)).toBeUndefined();
  });

  it("refuses a member, and treats another company's report like a made-up ID", async () => {
    const { reportId } = await newReport();
    expect(text(await approve(memberToken, reportId))).toMatch(/Forbidden \(403\)/);
    const madeUp = await approve(other.token, crypto.randomUUID());
    expect(madeUp.result?.isError).toBe(true);
    expect((await approve(other.token, reportId)).result).toEqual(madeUp.result);
    expect(await rowOf(reportId)).toMatchObject({ status: "awaiting_approval", approved_by: null });
  });

  it("says why a report that isn't a waiting draft can't be approved", async () => {
    const cases = [
      ["running", null, /still being built/],
      ["refused", END_REASONS.notAMember, /can't be approved any more.*no longer a member/],
      ["expired", END_REASONS.notApprovedInTime, /can't be approved any more.*within 7 days/],
      ["failed", END_REASONS.keptFailing, /can't be approved any more.*kept failing/],
    ] as const;
    for (const [state, reason, message] of cases) {
      const { reportId } = await newReport(state, { reason });
      const reply = await approve(admin.token, reportId);
      expect(reply.result?.isError, state).toBe(true);
      expect(text(reply), state).toMatch(message);
      expect((await rowOf(reportId)).status).toBe(state);
    }
  });
});

describe("rights lost between the approval and the publish step", () => {
  it.each([
    ["the approver was demoted", (approver: string, _starter: string) => demote(approver), END_REASONS.approverNotAdmin],
    ["the approver was removed", (approver: string, _starter: string) => remove(approver), END_REASONS.approverNotAdmin],
    ["the starter was removed", (_approver: string, starter: string) => remove(starter), END_REASONS.notAMember],
  ])("publishes nothing when %s", async (_what, loseRight, reason) => {
    const run = await newReport();
    const approver = await addPerson("admin");
    await using instance = await introspectWorkflowInstance(env.SALES_REPORTS, run.reportId);
    // The run is past its start and waiting before the right is taken away,
    // and the event carries what the tool sent when the approver was an admin.
    await start(run);
    await instance.waitForStepResult({ name: "check-start" });
    await loseRight(approver, run.tenant.userId);
    await sendApproval(run, approver);
    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toEqual({ status: "refused" });
    expect(await rowOf(run.reportId)).toMatchObject({ status: "refused", end_reason: reason, approved_by: null });

    const shown = await callTool(admin.token, "get_report_status", { run_id: run.reportId });
    expect(shown.result?.structuredContent).toMatchObject({ status: "refused", finished: true, error: reason, current_step: "stopped while waiting for an admin's approval" });
    expect(shown.result?.structuredContent).not.toHaveProperty("summary");
  });

  it("publishes nothing for an event that names no approver", async () => {
    const run = await newReport();
    await using instance = await introspectWorkflowInstance(env.SALES_REPORTS, run.reportId);
    await start(run);
    await (await env.SALES_REPORTS.get(run.reportId)).sendEvent({ type: APPROVAL_EVENT, payload: { approved: true } });
    await instance.waitForStatus("complete");
    expect(await rowOf(run.reportId)).toMatchObject({ status: "refused", approved_by: null });
  });
});

describe("the wait", () => {
  it("keeps an approval sent before the wait begins", async () => {
    const run = await newReport("running"); // so it must first read all pages
    await using instance = await introspectWorkflowInstance(env.SALES_REPORTS, run.reportId);
    await start(run);
    await sendApproval(run, admin.userId);
    await instance.waitForStatus("complete");
    expect(await rowOf(run.reportId)).toMatchObject({ status: "published", approved_by: admin.userId });
  });

  it("marks the report expired when nobody approves it in time", async () => {
    const run = await newReport();
    await using instance = await introspectWorkflowInstance(env.SALES_REPORTS, run.reportId);
    await instance.modify((m) => m.forceEventTimeout({ name: "wait-for-approval" }));
    await start(run);
    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toEqual({ status: "expired" });
    expect(await rowOf(run.reportId)).toMatchObject({ status: "expired", end_reason: END_REASONS.notApprovedInTime, approved_by: null });
  });

  // The Workflow's own code with a stand-in for Cloudflare's steps, because the
  // plugin can't make a wait fail with an error of our choice.
  it("goes by the draft's age when it doesn't know the error: expired after 7 days, failed before", async () => {
    const step = {
      do: async (_name: string, ...rest: unknown[]) => (rest.at(-1) as () => Promise<unknown>)(),
      waitForEvent: async () => { throw new Error("wording nobody has seen"); },
    } as unknown as WorkflowStep;
    const workflow = Object.create(GenerateSalesReport.prototype, { env: { value: env } }) as GenerateSalesReport;
    const runIt = ({ reportId, ...payload }: ReportRun) =>
      workflow.run({ payload, instanceId: reportId, timestamp: new Date() } as unknown as WorkflowEvent<ReportParams>, step);

    const young = await newReport();
    await expect(runIt(young)).rejects.toThrow("wording nobody has seen");
    expect(await rowOf(young.reportId)).toMatchObject({ status: "failed", end_reason: END_REASONS.keptFailing, approved_by: null });

    const old = await newReport();
    await withDb(shared, (db) => db.query("UPDATE reports SET updated_at = now() - interval '7 days' WHERE report_id = $1", [old.reportId]));
    expect(await runIt(old)).toEqual({ status: "expired" });
    expect(await rowOf(old.reportId)).toMatchObject({ status: "expired", end_reason: END_REASONS.notApprovedInTime, approved_by: null });
  });

  it("tells a timeout from any other error", () => {
    expect(isTimeout(Object.assign(new Error("x"), { name: "WorkflowTimeoutError" }))).toBe(true);
    expect(isTimeout(new Error("Execution timed out after 604800000ms"))).toBe(true);
    expect(isTimeout(new Error("Internal error"))).toBe(false);
  });
});

describe("the publish step", () => {
  it("publishes once when it fails once and is tried again, and when two admins approve", async () => {
    const run = await newReport();
    const second = await addPerson("admin");
    await using instance = await introspectWorkflowInstance(env.SALES_REPORTS, run.reportId);
    await instance.modify(async (m) => {
      await m.disableRetryDelays();
      await m.mockStepError({ name: "publish" }, new Error("simulated Neon outage"), 1);
    });
    await start(run);
    await sendApproval(run, admin.userId);
    await sendApproval(run, second);
    await instance.waitForStatus("complete");
    const published = await rowOf(run.reportId);
    expect(published).toMatchObject({ status: "published", approved_by: admin.userId });

    // Run once more, as after a lost answer: approver and time stay the same.
    expect(await publishReport(env, run, second)).toEqual({ status: "published" });
    expect(await rowOf(run.reportId)).toEqual(published);
  });

  it("throws, and publishes nothing, when a role can't be read", async () => {
    const run = await newReport();
    const broken = Object.create(env, { AUTH_DB: { value: { prepare: () => { throw new Error("simulated D1 outage"); } } } }) as Env;
    await expect(publishReport(broken, run, admin.userId)).rejects.toThrow("simulated D1 outage");
    expect(await rowOf(run.reportId)).toMatchObject({ status: "awaiting_approval", approved_by: null });
  });

  it("ends as failed when it keeps failing", async () => {
    const run = await newReport();
    await using instance = await introspectWorkflowInstance(env.SALES_REPORTS, run.reportId);
    await instance.modify(async (m) => {
      await m.disableRetryDelays();
      await m.mockStepError({ name: "publish" }, new Error("simulated Neon outage"));
    });
    await start(run);
    await sendApproval(run, admin.userId);
    await instance.waitForStatus("errored");
    expect(await rowOf(run.reportId)).toMatchObject({ status: "failed", end_reason: END_REASONS.keptFailing, approved_by: null });
  });
});
