import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { connectNewUser, connectToCompany, getAsBrowser, postAsBrowser, type TestUser } from "./auth-helper";
import { type McpReply, mcpHttpRequest } from "./mcp-client";

// Step 07's company tools: settings (Neon + KV cache), list_my_companies,
// and admin-only invite_member / remove_member with the invitation page.

async function call(token: string, name: string, args: Record<string, unknown> = {}): Promise<{ status: number; reply: McpReply }> {
  const response = await exports.default.fetch(mcpHttpRequest("tools/call", { name, arguments: args }, 1, token));
  return { status: response.status, reply: (await response.json()) as McpReply };
}
const as = (user: TestUser, name: string, args: Record<string, unknown> = {}) => call(user.token, name, args);
const sc = (r: { reply: McpReply }) => r.reply.result?.structuredContent as Record<string, any>;
const text = (r: { reply: McpReply }) => r.reply.result?.content[0]?.text ?? "";

async function companyOf(user: TestUser): Promise<string> {
  const row = await env.AUTH_DB.prepare("SELECT organizationId FROM member WHERE userId = ? ORDER BY createdAt LIMIT 1")
    .bind(user.userId)
    .first<{ organizationId: string }>();
  return row!.organizationId;
}
const setRole = (user: TestUser, orgId: string, role: string) =>
  env.AUTH_DB.prepare("UPDATE member SET role = ? WHERE userId = ? AND organizationId = ?").bind(role, user.userId, orgId).run();
const verifyEmail = (user: TestUser) => env.AUTH_DB.prepare("UPDATE user SET emailVerified = 1 WHERE id = ?").bind(user.userId).run();

describe("company settings", () => {
  let admin: TestUser;
  let other: TestUser;
  let orgId: string;

  beforeAll(async () => {
    admin = await connectNewUser("Settings Admin");
    other = await connectNewUser("Other Co");
    orgId = await companyOf(admin);
  });

  it("says plainly when a company has none yet, instead of assuming a default", async () => {
    const r = await as(admin, "get_company_settings");
    expect(sc(r)).toEqual({ settings: null, from_cache: false });
    expect(text(r)).toContain("no settings yet");
  });

  it("needs all three settings the first time", async () => {
    const r = await as(admin, "update_company_settings", { currency: "PKR" });
    expect(r.reply.result?.isError).toBe(true);
    expect(text(r)).toContain("all three");
  });

  it("saves them, then serves them from KV under the company's own key", async () => {
    const saved = await as(admin, "update_company_settings", { currency: "PKR", fiscal_year_start_month: 7, sales_threshold: 250000 });
    expect(sc(saved).settings).toMatchObject({ currency: "PKR", fiscal_year_start_month: 7, sales_threshold: 250000 });

    expect(sc(await as(admin, "get_company_settings")).from_cache).toBe(false);
    expect(await env.SETTINGS_CACHE.get(`org:${orgId}:settings`)).not.toBeNull();
    const cached = await as(admin, "get_company_settings");
    expect(sc(cached)).toMatchObject({ from_cache: true, settings: { currency: "PKR" } });
  }, 180_000);

  it("clears the cache on update, so the next read shows the change", async () => {
    await as(admin, "update_company_settings", { sales_threshold: 500000 });
    expect(await env.SETTINGS_CACHE.get(`org:${orgId}:settings`)).toBeNull();
    const r = await as(admin, "get_company_settings");
    expect(sc(r)).toMatchObject({ from_cache: false, settings: { sales_threshold: 500000, currency: "PKR" } });
  }, 180_000);

  it("never shows one company's settings to another", async () => {
    const r = await as(other, "get_company_settings");
    expect(sc(r).settings).toBeNull();
  });

  it("refuses a member with a 403-style error, and changes nothing", async () => {
    await setRole(admin, orgId, "member");
    try {
      const r = await as(admin, "update_company_settings", { currency: "USD" });
      expect(r.reply.result?.isError).toBe(true);
      expect(text(r)).toContain("Forbidden (403)");
      // Reading is still fine for a member.
      expect(sc(await as(admin, "get_company_settings")).settings.currency).toBe("PKR");
    } finally {
      await setRole(admin, orgId, "admin");
    }
  }, 180_000);
});

describe("members: invite, accept, list, remove", () => {
  let admin: TestUser;
  let invitee: TestUser;
  let stranger: TestUser;
  let orgId: string;
  let link: string;

  beforeAll(async () => {
    admin = await connectNewUser("Team Admin");
    invitee = await connectNewUser("Invitee");
    stranger = await connectNewUser("Stranger");
    orgId = await companyOf(admin);
  });

  it("lets an admin invite by email, and returns the same link when asked again", async () => {
    const first = await as(admin, "invite_member", { email: invitee.email.toUpperCase() });
    expect(first.reply.result?.isError, text(first)).toBeFalsy();
    link = sc(first).invitation_link;
    expect(link).toMatch(/\/accept-invitation\?id=/);
    expect(sc(await as(admin, "invite_member", { email: invitee.email })).invitation_link).toBe(link);
  });

  it("refuses a member, and refuses inviting someone who is already in", async () => {
    expect(text(await as(admin, "invite_member", { email: admin.email }))).toContain("already a member");
    await setRole(admin, orgId, "member");
    try {
      expect(text(await as(admin, "invite_member", { email: "x@example.com" }))).toContain("Forbidden (403)");
      expect(text(await as(admin, "remove_member", { email: invitee.email }))).toContain("Forbidden (403)");
    } finally {
      await setRole(admin, orgId, "admin");
    }
  });

  it("won't let the invitee accept until their email is verified", async () => {
    const id = new URL(link).searchParams.get("id")!;
    const pageHtml = await (await getAsBrowser(`/accept-invitation?id=${id}`, invitee.cookie)).text();
    expect(pageHtml).toContain("isn't verified");
    const refused = await postAsBrowser("/api/auth/organization/accept-invitation", { invitationId: id }, invitee.cookie);
    expect(refused.status).toBe(403);
  });

  it("won't let someone else accept it, even with a verified email", async () => {
    await verifyEmail(stranger);
    const id = new URL(link).searchParams.get("id")!;
    expect(await (await getAsBrowser(`/accept-invitation?id=${id}`, stranger.cookie)).text()).toContain("different email address");
    const refused = await postAsBrowser("/api/auth/organization/accept-invitation", { invitationId: id }, stranger.cookie);
    expect(refused.status).toBe(403);
  });

  it("lets the invitee accept once verified, and they then see both companies", async () => {
    await verifyEmail(invitee);
    const id = new URL(link).searchParams.get("id")!;
    expect(await (await getAsBrowser(`/accept-invitation?id=${id}`, invitee.cookie)).text()).toContain("Join ");
    const accepted = await postAsBrowser("/api/auth/organization/accept-invitation", { invitationId: id }, invitee.cookie);
    expect(accepted.status, await accepted.clone().text()).toBe(200);

    const mine = await as(invitee, "list_my_companies");
    const companies = sc(mine).companies as { name: string; role: string; current: boolean }[];
    expect(companies).toHaveLength(2);
    expect(companies.filter((c) => c.current)).toHaveLength(1);
    expect(text(mine)).toContain("connect again");
  }, 180_000);

  it("removes a member, who loses access on their next call with a token for that company", async () => {
    const token = await connectToCompany(invitee, orgId);
    expect((await call(token, "describe_schema")).status).toBe(200);

    expect(text(await as(admin, "remove_member", { email: stranger.email }))).toContain("No member of this company");
    expect(text(await as(admin, "remove_member", { email: admin.email }))).toContain("can't remove themselves");
    const removed = await as(admin, "remove_member", { email: invitee.email });
    expect(removed.reply.result?.isError, text(removed)).toBeFalsy();

    const after = await call(token, "describe_schema");
    expect(after.status).toBe(403);
  }, 180_000);
});
