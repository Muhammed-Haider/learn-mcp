import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { withDb } from "../src/db/client";
import { copyDemoData } from "../scripts/lib/seed";
import { connectNewUser, type TestUser } from "./auth-helper";
import { type McpReply, mcpHttpRequest, mcpRequest, resultOf } from "./mcp-client";

// Negative tests for the tenant context (src/tenant/). Membership decides
// which company's data a call may touch; the role decides what it may do
// there. Both are read on every request, so the same, still-valid token
// loses access on the very next call.

async function call(user: TestUser, name: string, args: Record<string, unknown>): Promise<{ status: number; reply: McpReply }> {
  const response = await exports.default.fetch(mcpHttpRequest("tools/call", { name, arguments: args }, 1, user.token));
  return { status: response.status, reply: (await response.json()) as McpReply };
}

async function companyOf(user: TestUser): Promise<string> {
  const row = await env.AUTH_DB.prepare("SELECT organizationId FROM member WHERE userId = ?").bind(user.userId).first<{ organizationId: string }>();
  return row!.organizationId;
}

function setRole(user: TestUser, role: string) {
  return env.AUTH_DB.prepare("UPDATE member SET role = ? WHERE userId = ?").bind(role, user.userId).run();
}

describe("a removed member", () => {
  it("is refused on the next tool call, with a token that is still valid", async () => {
    const user = await connectNewUser("Leaver");
    expect((await call(user, "describe_schema", {})).status).toBe(200);
    await env.AUTH_DB.prepare("DELETE FROM member WHERE userId = ?").bind(user.userId).run();
    const { status, reply } = await call(user, "describe_schema", {});
    expect(status).toBe(403);
    expect(reply.error?.message).toContain("no longer a member");
  });
});

describe("a demoted admin", () => {
  it("loses the admin tool on the next call, and gets it back when promoted again", async () => {
    const user = await connectNewUser("Admin");
    const before = await call(user, "list_company_members", {});
    expect(before.reply.result?.isError).toBeUndefined();

    await setRole(user, "member");
    const demoted = await call(user, "list_company_members", {});
    expect(demoted.status).toBe(200); // still a member, so the request itself is fine
    expect(demoted.reply.result?.isError).toBe(true);
    expect(demoted.reply.result?.content[0]?.text).toContain("Forbidden (403)");

    // Reading tools still work for a member: the role limits what they may
    // do, not which company they are in.
    expect((await call(user, "describe_schema", {})).reply.result?.isError).toBeUndefined();

    await setRole(user, "admin");
    expect((await call(user, "list_company_members", {})).reply.result?.isError).toBeUndefined();
  });
});

describe("a tool argument that names another company", () => {
  let seller: TestUser;
  let outsider: TestUser;
  let sellerOrg: string;

  beforeAll(async () => {
    seller = await connectNewUser("Seller");
    outsider = await connectNewUser("Outsider");
    sellerOrg = await companyOf(seller);
    await withDb(env.OWNER_DATABASE_URL, (db) => copyDemoData(db, sellerOrg));
  });

  it("can't be declared: no tool's input schema has a company or user field", async () => {
    const tools = resultOf((await mcpRequest("tools/list", {})).body).tools ?? [];
    expect(tools.length).toBeGreaterThan(0);
    for (const tool of tools) {
      const fields = Object.keys(tool.inputSchema?.properties ?? {});
      for (const field of fields) {
        expect(field, `${tool.name}.${field}`).not.toMatch(/org|company|tenant|user_?id|member/i);
      }
    }
  });

  it("is ignored when sent anyway: the answer is still the caller's own company", async () => {
    // The outsider's company is empty; the seller's has 184 orders. Every
    // spelling of "use the seller's company" must change nothing.
    const smuggled = { org_id: sellerOrg, orgId: sellerOrg, tenant: sellerOrg, company: sellerOrg, user_id: seller.userId };
    const schema = await call(outsider, "describe_schema", smuggled);
    const tables = schema.reply.result?.structuredContent?.tables as { name: string; rowsInYourCompany: number }[];
    expect(tables.find((t) => t.name === "orders")?.rowsInYourCompany).toBe(0);

    const orders = await call(outsider, "list_orders", smuggled);
    expect(orders.reply.result?.isError).toBeFalsy();
    expect(orders.reply.result?.structuredContent?.orders).toEqual([]);

    // The control: the seller does see their own orders.
    const own = await call(seller, "describe_schema", {});
    const ownTables = own.reply.result?.structuredContent?.tables as { name: string; rowsInYourCompany: number }[];
    expect(ownTables.find((t) => t.name === "orders")?.rowsInYourCompany).toBe(184);
  }, 180_000);
});
