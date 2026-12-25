import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { createExecutionContext, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DatabaseUnavailableError, type Db, forTenant, withDb } from "../src/db/client";
import { userStateFor } from "../src/state/for-user";
import type { Draft } from "../src/state/user-state";
import type { TenantContext } from "../src/tenant/context";
import { NO_SUCH_CUSTOMER, NO_SUCH_PRODUCT } from "../src/tools/create-order";
import { registerDraftTools } from "../src/tools/draft";
import { writeLimiter } from "../src/tools/write-limit";
import { copyDemoData } from "../scripts/lib/seed";
import { connectNewUser, connectToCompany, type TestUser } from "./auth-helper";
import { type McpReply, mcpHttpRequest } from "./mcp-client";

// The draft tools, called over /mcp as Claude would, with a real Durable
// Object and this run's throwaway Neon branch.

async function callAs(token: string, name: string, args: Record<string, unknown> = {}): Promise<McpReply> {
  const response = await exports.default.fetch(mcpHttpRequest("tools/call", { name, arguments: args }, 1, token));
  return (await response.json()) as McpReply;
}
const data = (reply: McpReply) => {
  expect(reply.result?.isError, JSON.stringify(reply)).toBeFalsy();
  return reply.result?.structuredContent as Record<string, any>; // any: each test reads only the fields it checks
};
const errorText = (reply: McpReply) => (reply.result?.isError ? reply.result.content[0]?.text : undefined);

async function companyOf(user: TestUser): Promise<string> {
  const row = await env.AUTH_DB.prepare("SELECT organizationId FROM member WHERE userId = ?").bind(user.userId).first<{ organizationId: string }>();
  return row!.organizationId;
}

const CUSTOMER = "Ayesha Traders";
let seller: TestUser;
let ctx: TenantContext;
let products: { name: string; price: number }[];

const orderCount = () =>
  withDb(env.OWNER_DATABASE_URL, async (db) => (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [ctx.orgId])).rows[0]!.n);
// Writes straight into the object's storage, to recreate a moment a test
// can't time: for example, just after the order was saved.
const putDraft = (draft: Draft) => runInDurableObject(userStateFor(ctx), (_object, state) => state.storage.kv.put("draft", draft));

beforeAll(async () => {
  seller = await connectNewUser("Draft Seller");
  ctx = { orgId: await companyOf(seller), userId: seller.userId, role: "admin", tier: "shared", requestId: "test" };
  products = await withDb(env.OWNER_DATABASE_URL, async (db) => {
    await copyDemoData(db, ctx.orgId);
    return (await db.query("SELECT name, list_price::float8 AS price FROM products WHERE org_id = $1 ORDER BY name LIMIT 3", [ctx.orgId])).rows;
  });
});

beforeEach(async () => {
  await runInDurableObject(userStateFor(ctx), (_object, state) => state.storage.deleteAll());
});

describe("building a draft over several calls", () => {
  it("keeps it between calls, shows today's prices, and submits it as one order", async () => {
    const [first, second] = products;
    const before = await orderCount();
    await callAs(seller.token, "add_to_draft", { customer: "ayesha traders" });
    await callAs(seller.token, "add_to_draft", { items: [{ product: first!.name.toUpperCase(), quantity: 2 }] });
    const added = data(await callAs(seller.token, "add_to_draft", { items: [{ product: second!.name, quantity: 1 }] }));
    // The catalogue's own spelling, whatever was typed.
    expect(added).toEqual({ customer: CUSTOMER, items: [{ product: first!.name, quantity: 2 }, { product: second!.name, quantity: 1 }] });

    const view = data(await callAs(seller.token, "view_draft"));
    const total = 2 * first!.price + second!.price;
    expect(view).toMatchObject({ empty: false, customer: CUSTOMER, still_needed: [] });
    expect(view.estimated_total).toBeCloseTo(total, 2);
    expect(await orderCount()).toBe(before); // nothing recorded yet

    const order = data(await callAs(seller.token, "submit_draft"));
    expect(order).toMatchObject({ customer: CUSTOMER, already_recorded: false, order_no: expect.stringMatching(/^SO-\d{4,}$/) });
    expect(order.total).toBeCloseTo(total, 2);
    expect(await orderCount()).toBe(before + 1);

    expect(data(await callAs(seller.token, "view_draft"))).toMatchObject({ empty: true, lines: [] });
    expect(errorText(await callAs(seller.token, "submit_draft"))).toMatch(/no draft order/);
    expect(await orderCount()).toBe(before + 1);
  });

  it("replaces a quantity rather than adding to it", async () => {
    const product = products[0]!.name;
    await callAs(seller.token, "add_to_draft", { items: [{ product, quantity: 5 }] });
    expect(data(await callAs(seller.token, "add_to_draft", { items: [{ product, quantity: 8 }] })).items).toEqual([{ product, quantity: 8 }]);
  });

  it("refuses an unknown customer or product and leaves the draft as it was", async () => {
    const product = products[0]!.name;
    await callAs(seller.token, "add_to_draft", { items: [{ product, quantity: 5 }] });
    expect(errorText(await callAs(seller.token, "add_to_draft", { customer: "Nobody Ltd" }))).toContain(NO_SUCH_CUSTOMER);
    const mixed = await callAs(seller.token, "add_to_draft", { items: [{ product, quantity: 9 }, { product: "Flux Capacitor", quantity: 1 }] });
    expect(errorText(mixed)).toContain(NO_SUCH_PRODUCT);
    expect(errorText(await callAs(seller.token, "add_to_draft", {}))).toMatch(/customer, products, or both/);
    expect(data(await callAs(seller.token, "view_draft"))).toMatchObject({ customer: null, lines: [{ product, quantity: 5 }] });
  });

  it("says what is missing instead of submitting half a draft, and clears on request", async () => {
    await callAs(seller.token, "add_to_draft", { items: [{ product: products[0]!.name, quantity: 1 }] });
    expect(errorText(await callAs(seller.token, "submit_draft"))).toMatch(/no customer/);
    expect(data(await callAs(seller.token, "clear_draft"))).toEqual({ cleared: true });
    expect(data(await callAs(seller.token, "clear_draft"))).toEqual({ cleared: false });
    await callAs(seller.token, "add_to_draft", { customer: CUSTOMER });
    expect(errorText(await callAs(seller.token, "submit_draft"))).toMatch(/no products/);
  });
});

describe("submitting exactly once", () => {
  const fill = () => callAs(seller.token, "add_to_draft", { customer: CUSTOMER, items: [{ product: products[0]!.name, quantity: 2 }] });

  it("returns the SAME order when the draft was saved but not cleared", async () => {
    await fill();
    const saved = (await userStateFor(ctx).getDraft())!;
    const first = data(await callAs(seller.token, "submit_draft"));
    const after = await orderCount();

    await putDraft({ ...saved, submitting: true }); // as if clearing had failed
    const again = data(await callAs(seller.token, "submit_draft"));
    expect(again).toEqual({ ...first, already_recorded: true });
    expect(await orderCount()).toBe(after);
    expect(await userStateFor(ctx).getDraft()).toBeNull();
  });

  it("makes one order from two submits at the same moment", async () => {
    await fill();
    const before = await orderCount();
    const replies = await Promise.all([callAs(seller.token, "submit_draft"), callAs(seller.token, "submit_draft")]);
    expect(await orderCount()).toBe(before + 1);
    // The second gets the same order, or finds the draft already gone.
    const numbers = replies.filter((r) => !r.result?.isError).map((r) => data(r).order_no);
    expect(new Set(numbers).size).toBe(1);
  });

  it("keeps the draft, and lets it be edited, when a product has left the catalogue", async () => {
    await fill();
    const draft = (await userStateFor(ctx).getDraft())!;
    await putDraft({ ...draft, items: [{ product: "Discontinued Thing", quantity: 1 }] });
    const before = await orderCount();
    expect(data(await callAs(seller.token, "view_draft")).still_needed[0]).toContain("Discontinued Thing");
    expect(errorText(await callAs(seller.token, "submit_draft"))).toMatch(/draft was kept/);
    expect(await orderCount()).toBe(before);
    expect(await userStateFor(ctx).getDraft()).toMatchObject({ id: draft.id, submitting: false });
  });

  it("freezes the draft when the connection drops, then finds out what happened on the next submit", async () => {
    // Saves the order for real, then loses the answer, as a dropped connection
    // would. The reply can't say whether it was saved.
    const real = forTenant(env.HYPERDRIVE.connectionString, ctx.orgId);
    const losesTheAnswer: Db = async (work, options) => {
      await real(work, options);
      throw new DatabaseUnavailableError(new Error("simulated drop"));
    };
    const handler = createMcpHandler(() => {
      const server = new McpServer({ name: "dropped-connection-test", version: "1.0.0" });
      registerDraftTools(server, losesTheAnswer, () => userStateFor(ctx), ctx, writeLimiter(() => userStateFor(ctx), ctx));
      return server;
    });

    await fill();
    const before = await orderCount();
    const dropped = await handler(mcpHttpRequest("tools/call", { name: "submit_draft", arguments: {} }), env, createExecutionContext());
    expect(errorText((await dropped.json()) as McpReply)).toMatch(/Call submit_draft again/);

    // Changing it now could lose the change or double the order.
    expect(errorText(await fill())).toMatch(/being submitted/);
    expect(errorText(await callAs(seller.token, "clear_draft"))).toMatch(/being submitted/);

    expect(data(await callAs(seller.token, "submit_draft"))).toMatchObject({ already_recorded: true });
    expect(await orderCount()).toBe(before + 1);
    expect(data(await callAs(seller.token, "view_draft")).empty).toBe(true);
  });
});

describe("one person in two companies", () => {
  it("has a separate draft in each", async () => {
    const other = await connectNewUser("Other Company Admin");
    const otherOrg = await companyOf(other);
    await env.AUTH_DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)")
      .bind(crypto.randomUUID(), otherOrg, seller.userId, new Date().toISOString())
      .run();
    const tokenInOther = await connectToCompany(seller, otherOrg);

    await callAs(seller.token, "add_to_draft", { customer: CUSTOMER });
    expect(data(await callAs(tokenInOther, "view_draft")).empty).toBe(true);
    expect(data(await callAs(tokenInOther, "clear_draft"))).toEqual({ cleared: false });
    expect(data(await callAs(seller.token, "view_draft")).customer).toBe(CUSTOMER);
  });
});
