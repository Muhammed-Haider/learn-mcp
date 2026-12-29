import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { withDb } from "../src/db/client";
import { userStateFor } from "../src/state/for-user";
import type { UserState } from "../src/state/user-state";
import type { TenantContext } from "../src/tenant/context";
import { writeLimiter } from "../src/tools/write-limit";
import { copyDemoData } from "../scripts/lib/seed";
import { connectNewUser, type TestUser } from "./auth-helper";
import { type McpReply, mcpHttpRequest } from "./mcp-client";

// The write limit: at most 20 write calls per user in any 60 seconds. Tests
// don't wait for the clock: they store call times that are already old.

const someone: TenantContext = { orgId: "acme", userId: "u1", role: "member", tier: "shared", requestId: "r1" };
const storedWrites = (ctx: TenantContext) => runInDurableObject(userStateFor(ctx), (_object, state) => state.storage.kv.get<number[]>("writes") ?? []);
const setWrites = (ctx: TenantContext, times: number[]) => runInDurableObject(userStateFor(ctx), (_object, state) => state.storage.kv.put("writes", times));
const secondsAgo = (seconds: number, count: number) => Array.from({ length: count }, () => Date.now() - seconds * 1000);

describe("counting in the user's object", () => {
  it("lets exactly 20 of 25 simultaneous calls through", async () => {
    // A separate stub each, as 25 separate requests would have.
    const slots = await Promise.all(Array.from({ length: 25 }, () => userStateFor(someone).takeWriteSlot()));
    expect(slots.filter((s) => s.allowed)).toHaveLength(20);
    for (const slot of slots) {
      if (slot.allowed) continue;
      expect(slot.retryAfterSeconds).toBeGreaterThan(50);
      expect(slot.retryAfterSeconds).toBeLessThanOrEqual(60);
    }
  });

  it("opens a place as each call turns a minute old, not all at once on the minute", async () => {
    const ctx = { ...someone, orgId: "globex" };
    await setWrites(ctx, [...secondsAgo(61, 1), ...secondsAgo(30, 19)]);
    expect((await userStateFor(ctx).takeWriteSlot()).allowed).toBe(true); // the old one no longer counts
    const next = await userStateFor(ctx).takeWriteSlot();
    expect(next.allowed).toBe(false);
    if (!next.allowed) expect(next.retryAfterSeconds).toBeGreaterThan(25);
    if (!next.allowed) expect(next.retryAfterSeconds).toBeLessThanOrEqual(30);
  });

  it("doesn't count refused calls, so trying too early doesn't lengthen the wait", async () => {
    const ctx = { ...someone, orgId: "initech" };
    const full = secondsAgo(40, 20);
    await setWrites(ctx, full);
    for (let i = 0; i < 5; i++) expect((await userStateFor(ctx).takeWriteSlot()).allowed).toBe(false);
    expect(await storedWrites(ctx)).toEqual(full);
  });

  it("counts each user in each company separately", async () => {
    const ctx = { ...someone, orgId: "umbrella" };
    await setWrites(ctx, secondsAgo(1, 20));
    expect((await userStateFor(ctx).takeWriteSlot()).allowed).toBe(false);
    expect((await userStateFor({ ...ctx, userId: "u2" }).takeWriteSlot()).allowed).toBe(true);
    expect((await userStateFor({ ...ctx, orgId: "hooli" }).takeWriteSlot()).allowed).toBe(true);
  });

  it("refuses the write when the count can't be reached", async () => {
    const broken = () => ({ takeWriteSlot: () => Promise.reject(new Error("simulated outage")) }) as unknown as DurableObjectStub<UserState>;
    const refused = await writeLimiter(broken, someone)("create_order");
    expect(refused?.isError).toBe(true);
    expect(refused?.content[0]?.text).toMatch(/changed nothing\. Try the same call again/);
    expect(refused?.content[0]?.text).not.toContain("simulated outage");
  });
});

describe("the write tools over /mcp", () => {
  // Valid input for every tool that isn't read-only. A new write tool must be
  // added here, and the test below then proves that it checks the limit.
  const items = [{ product: "USB-C Cable 1m", quantity: 1 }];
  const writes: Record<string, Record<string, unknown>> = {
    create_order: { customer: "Ayesha Traders", items },
    bulk_import_orders: { csv: "order_date,customer,product,quantity,unit_price\n2026-01-05,Ayesha Traders,USB-C Cable 1m,1,450" },
    generate_sales_report: { start_month: "2026-01", end_month: "2026-03" },
    start_sales_report: { year: 2026 },
    approve_report: { run_id: "00000000-0000-4000-8000-000000000000" },
    add_to_draft: { customer: "Ayesha Traders", items },
    submit_draft: {},
    clear_draft: {},
    update_company_settings: { currency: "PKR", fiscal_year_start_month: 7, sales_threshold: 100 },
    update_company_playbook: { monthly_revenue_target: 1, product_terms: [], sign_off_steps: [] },
    add_policy_document: { document_id: "limited", text: "# Rules\n\n1. A rule." },
    invite_member: { email: "limited@example.com" },
    remove_member: { email: "limited@example.com" },
  };

  let user: TestUser;
  let ctx: TenantContext;
  const request = async (method: string, params: Record<string, unknown>) =>
    (await (await exports.default.fetch(mcpHttpRequest(method, params, 1, user.token))).json()) as McpReply;
  const call = (name: string, args: Record<string, unknown>) => request("tools/call", { name, arguments: args });
  const orderCount = () =>
    withDb(env.OWNER_DATABASE_URL, async (db) => (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [ctx.orgId])).rows[0]!.n);

  beforeAll(async () => {
    user = await connectNewUser("Busy Seller");
    const row = await env.AUTH_DB.prepare("SELECT organizationId FROM member WHERE userId = ?").bind(user.userId).first<{ organizationId: string }>();
    ctx = { orgId: row!.organizationId, userId: user.userId, role: "admin", tier: "shared", requestId: "test" };
    await withDb(env.OWNER_DATABASE_URL, (db) => copyDemoData(db, ctx.orgId));
  });
  beforeEach(() => setWrites(ctx, []));

  it("refuses every tool that isn't read-only once the limit is reached, and says when to try again", async () => {
    const listed = (await request("tools/list", {})).result?.tools ?? [];
    expect(listed.filter((t) => t.annotations?.readOnlyHint !== true).map((t) => t.name).sort()).toEqual(Object.keys(writes).sort());

    const before = await orderCount();
    for (const [name, args] of Object.entries(writes)) {
      // Refilled each time, so a slow connection can't outlast the minute.
      await setWrites(ctx, secondsAgo(0, 20));
      const { result } = await call(name, args);
      expect(result?.isError, name).toBe(true);
      expect(result?.content[0]?.text, name).toMatch(/Write limit reached: at most 20 .* Wait \d+ seconds/);
    }
    expect(await orderCount()).toBe(before);
    expect(await userStateFor(ctx).getDraft()).toBeNull();
  });

  it("still answers tools that only read, and writes again when the minute has passed", async () => {
    await setWrites(ctx, secondsAgo(0, 20));
    expect((await call("list_orders", { limit: 1 })).result?.isError).toBeFalsy();
    expect((await call("view_draft", {})).result?.isError).toBeFalsy();
    expect(await storedWrites(ctx)).toHaveLength(20); // reads aren't counted

    await setWrites(ctx, secondsAgo(61, 20));
    const before = await orderCount();
    expect((await call("create_order", writes.create_order!)).result?.isError).toBeFalsy();
    expect(await orderCount()).toBe(before + 1);
    expect(await storedWrites(ctx)).toHaveLength(1);
  });
});
