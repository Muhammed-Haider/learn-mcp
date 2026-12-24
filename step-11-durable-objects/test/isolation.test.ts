import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { connectNewUser, type TestUser } from "./auth-helper";
import { type McpReply, mcpHttpRequest } from "./mcp-client";

// Calls a tool as a particular user (their own access token).
async function callAs(user: TestUser, name: string, args: Record<string, unknown>): Promise<McpReply> {
  const response = await exports.default.fetch(
    mcpHttpRequest("tools/call", { name, arguments: args }, 1, user.token),
  );
  return (await response.json()) as McpReply;
}

describe("list_company_members is for admins only", () => {
  it("works for an admin and lists only their company", async () => {
    const owner = await connectNewUser("Owner");
    const reply = await callAs(owner, "list_company_members", {});
    expect(reply.result?.isError).toBeUndefined();
    const members = reply.result?.structuredContent?.members as { userId: string; role: string }[];
    expect(members).toEqual([expect.objectContaining({ userId: owner.userId, role: "admin" })]);
  });

  it("returns a 403-style error for a member", async () => {
    const user = await connectNewUser("Member");
    // Demote them in their company: the role is read on every request, so
    // the same token now belongs to a member.
    await env.AUTH_DB.prepare("UPDATE member SET role = 'member' WHERE userId = ?").bind(user.userId).run();
    const reply = await callAs(user, "list_company_members", {});
    expect(reply.result?.isError).toBe(true);
    expect(reply.result?.content[0]?.text).toContain("Forbidden (403)");
  });
});
