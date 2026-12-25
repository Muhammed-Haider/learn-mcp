import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Auth } from "../auth/config";
import type { TenantContext } from "../tenant/context";
import { toolError } from "./errors";
import { logToolFailure } from "../log";
import type { LimitWrite } from "./write-limit";

// Admin-only member management for the caller's company (book lesson 18.14).
//
// Better Auth's organization endpoints expect a signed-in browser session,
// and an MCP call carries the connector's OAuth token instead. So these
// tools write through Better Auth's database adapter themselves, always for
// ctx.orgId (the company in the token), after checking ctx.role (read from
// the membership table on this request). No input names a company or a user
// ID: a person is named by email, and only inside the caller's company.
//
// The server sends no email. invite_member returns a link for the admin to
// pass on; the invitee opens it, signs in, and accepts on the server's own
// page, which accepts only for a signed-in user whose VERIFIED email matches
// the invitation (see TENANCY.md for that limit).

export const ACCEPT_INVITATION_PATH = "/accept-invitation";
const INVITATION_DAYS = 7;

function forbidden(tool: string): ReturnType<typeof toolError> {
  return toolError(
    `Forbidden (403): ${tool} is only for company admins, and this user is a member. ` +
      "Don't retry; tell the user to ask one of their company's admins.",
  );
}

const email = z
  .email("Give the person's email address, such as ali@example.com.")
  .max(254, "An email address can be at most 254 characters.")
  .transform((e) => e.toLowerCase());

interface MemberRow {
  memberId: string;
  userId: string;
  role: string;
}

// The member of THIS company with this email, or null.
async function memberByEmail(authDb: D1Database, orgId: string, address: string): Promise<MemberRow | null> {
  return authDb
    .prepare(
      `SELECT m.id AS memberId, m.userId, m.role FROM member m JOIN user u ON u.id = m.userId
        WHERE m.organizationId = ? AND lower(u.email) = ?`,
    )
    .bind(orgId, address)
    .first<MemberRow>();
}

export function registerMemberTools(
  server: McpServer,
  makeAuth: () => Auth,
  authDb: D1Database,
  baseUrl: string,
  ctx: TenantContext,
  limitWrite: LimitWrite,
): void {
  server.registerTool(
    "invite_member",
    {
      title: "Invite a member",
      description:
        "Invite a person, by email, to join the user's own company as a member or an admin. Only company admins may use " +
        "it; for anyone else it returns a 403 'forbidden' error, so don't retry it for a member. Stockroom sends no " +
        "email: the reply has an invitation link for the admin to send the person themselves. The person must sign in " +
        "with that same email, and it must be verified, to accept. Inviting the same email again returns the same link.",
      inputSchema: z.object({
        email: email.describe("The email address of the person to invite."),
        role: z.enum(["member", "admin"]).default("member").describe("Their role in the company. Defaults to member."),
      }),
      outputSchema: z.object({ email: z.string(), role: z.string(), invitation_link: z.string(), expires_at: z.string() }),
      // Adds an invitation (not read-only, nothing removed); repeating it
      // returns the same pending invitation (idempotent).
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ email: address, role }) => {
      const refused = await limitWrite("invite_member");
      if (refused) return refused;
      if (ctx.role !== "admin") return forbidden("invite_member");
      try {
        if (await memberByEmail(authDb, ctx.orgId, address)) {
          return toolError(`${address} is already a member of this company, so there is nothing to invite.`);
        }
        const link = (id: string) => `${baseUrl}${ACCEPT_INVITATION_PATH}?id=${encodeURIComponent(id)}`;
        const pending = await authDb
          .prepare(
            `SELECT id, role, expiresAt FROM invitation
              WHERE organizationId = ? AND lower(email) = ? AND status = 'pending' AND expiresAt > ?
              ORDER BY createdAt DESC LIMIT 1`,
          )
          .bind(ctx.orgId, address, new Date().toISOString())
          .first<{ id: string; role: string; expiresAt: string }>();
        if (pending) {
          const result = { email: address, role: pending.role, invitation_link: link(pending.id), expires_at: pending.expiresAt };
          return {
            content: [{ type: "text", text: `${address} already has a pending invitation (${pending.role}). Link: ${result.invitation_link}` }],
            structuredContent: result,
          };
        }
        const { adapter } = await makeAuth().$context;
        const now = new Date();
        const expiresAt = new Date(now.getTime() + INVITATION_DAYS * 24 * 60 * 60 * 1000);
        const invitation = await adapter.create<Record<string, unknown>, { id: string }>({
          model: "invitation",
          data: { organizationId: ctx.orgId, email: address, role, status: "pending", expiresAt, createdAt: now, inviterId: ctx.userId },
        });
        const result = { email: address, role, invitation_link: link(invitation.id), expires_at: expiresAt.toISOString() };
        return {
          content: [
            {
              type: "text",
              text:
                `Invited ${address} as ${role}. Stockroom sends no email, so give them this link: ${result.invitation_link} ` +
                `(valid ${INVITATION_DAYS} days). They must sign in with ${address}, and that address must be verified.`,
            },
          ],
          structuredContent: result,
        };
      } catch (error) {
        logToolFailure(ctx, "invite_member", error);
        return toolError("The sign-in database didn't respond, so nobody was invited. Try again in a minute.");
      }
    },
  );

  server.registerTool(
    "remove_member",
    {
      title: "Remove a member",
      description:
        "Remove a person, by email, from the user's own company. They lose access to the company's data on their very " +
        "next call, even with a token they already have. Only company admins may use it; for anyone else it returns a " +
        "403 'forbidden' error, so don't retry it for a member. Confirm with the user before calling it. An admin can't " +
        "remove themselves.",
      inputSchema: z.object({ email: email.describe("The email address of the member to remove.") }),
      outputSchema: z.object({ removed: z.string() }),
      // Removes access (destructive); removing someone already gone changes
      // nothing more (idempotent).
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ email: address }) => {
      const refused = await limitWrite("remove_member");
      if (refused) return refused;
      if (ctx.role !== "admin") return forbidden("remove_member");
      try {
        const target = await memberByEmail(authDb, ctx.orgId, address);
        // The same answer whether the person doesn't exist or belongs to
        // another company, so nothing is learned about other companies.
        if (!target) return toolError(`No member of this company has the email ${address}. Check the address with list_company_members.`);
        if (target.userId === ctx.userId) {
          return toolError("An admin can't remove themselves. Ask another admin of the company to do it.");
        }
        const { adapter } = await makeAuth().$context;
        await adapter.delete({
          model: "member",
          where: [
            { field: "id", value: target.memberId },
            { field: "organizationId", value: ctx.orgId },
          ],
        });
        return {
          content: [{ type: "text", text: `Removed ${address} from this company. Their next call to Stockroom will be refused.` }],
          structuredContent: { removed: address },
        };
      } catch (error) {
        logToolFailure(ctx, "remove_member", error);
        return toolError("The sign-in database didn't respond, so nobody was removed. Try again in a minute.");
      }
    },
  );
}
