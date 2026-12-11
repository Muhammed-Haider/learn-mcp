import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "../tenant/context";
import { toolError } from "./errors";
import { logToolFailure } from "../log";

// An admin-only tool, to show a role check at work. The role comes from the
// membership table on this very request (see src/tenant/resolve.ts), so an admin
// who is demoted loses access on their next call.

const memberSchema = z.object({
  userId: z.string(),
  name: z.string(),
  email: z.string(),
  role: z.string(),
  joinedAt: z.string(),
});

export function registerListCompanyMembers(server: McpServer, db: D1Database, ctx: TenantContext): void {
  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "List the people in the user's current company, with each person's name, email, role (admin or member) and join date. " +
        "Only company admins may use it; for anyone else it returns a 403 'forbidden' error, so don't retry it for a member. " +
        "Use it when an admin asks who is in their company or what role someone has.",
      inputSchema: z.object({
        limit: z
          .number()
          .int("The limit must be a whole number from 1 to 100.")
          .min(1, "The limit must be at least 1.")
          .max(100, "The limit can be at most 100.")
          .default(50)
          .describe("How many members to return, from 1 to 100, oldest member first. Defaults to 50."),
      }),
      outputSchema: z.object({ members: z.array(memberSchema), truncated: z.boolean() }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ limit }) => {
      // The check happens on the server, every call. Hiding the tool from
      // members wouldn't be enough: a client can call any tool by name.
      if (ctx.role !== "admin") {
        return toolError(
          "Forbidden (403): list_company_members is only for company admins, and this user is a member. " +
            "Don't retry; tell the user to ask one of their company's admins.",
        );
      }
      let rows: { userId: string; name: string; email: string; role: string; createdAt: string }[];
      try {
        // Only this company's members: the company comes from the verified
        // token, never from the model. One extra row tells us if there are more.
        ({ results: rows } = await db
          .prepare(
            `SELECT m.userId, u.name, u.email, m.role, m.createdAt
               FROM member m JOIN user u ON u.id = m.userId
              WHERE m.organizationId = ?
              ORDER BY m.createdAt
              LIMIT ?`,
          )
          .bind(ctx.orgId, limit + 1)
          .all());
      } catch (error) {
        logToolFailure(ctx, "list_company_members", error);
        return toolError("The member list didn't load. Try the same call again in a few seconds.");
      }
      const truncated = rows.length > limit;
      const members = rows.slice(0, limit).map((r) => ({
        userId: r.userId,
        name: r.name,
        email: r.email,
        role: r.role,
        joinedAt: String(r.createdAt),
      }));
      const lines = members.map((m) => `- ${m.name} <${m.email}>: ${m.role}`);
      const text =
        `${members.length} member${members.length === 1 ? "" : "s"}:\n${lines.join("\n")}` +
        (truncated ? `\nMore members exist: call again with a higher limit (at most 100).` : "");
      return { content: [{ type: "text", text }], structuredContent: { members, truncated } };
    },
  );
}
