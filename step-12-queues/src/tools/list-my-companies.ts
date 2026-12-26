import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "../tenant/context";
import { toolError } from "./errors";
import { logToolFailure } from "../log";

// The companies the user belongs to, and which one this connection speaks
// for. It changes nothing: a token speaks for the company picked when the
// user connected, for its whole life (book lesson 18.10). To work in another
// company, the user reconnects and picks it. A "switch company" tool would
// let a model, or text it read, move a call into another company.

const RECONNECT =
  "To work in another company, disconnect Stockroom in the AI app's connector settings, connect again, and pick " +
  "that company on the sign-in screen. This connection always stays with the company it was made for.";

export function registerListMyCompanies(server: McpServer, authDb: D1Database, ctx: TenantContext): void {
  server.registerTool(
    "list_my_companies",
    {
      title: "List my companies",
      description:
        "List the companies the user belongs to, with their role in each, and which one this connection is working in. " +
        "Use it when the user asks which companies they have or how to work in another one. It can't switch: the " +
        "reply tells the user how to reconnect for another company. Takes no input.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        companies: z.array(z.object({ name: z.string(), role: z.string(), current: z.boolean() })),
        how_to_switch: z.string(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      let rows: { id: string; name: string; role: string }[];
      try {
        // Only the caller's own memberships: the user comes from the token.
        ({ results: rows } = await authDb
          .prepare(
            `SELECT o.id, o.name, m.role FROM member m JOIN organization o ON o.id = m.organizationId
              WHERE m.userId = ? ORDER BY m.createdAt LIMIT 100`,
          )
          .bind(ctx.userId)
          .all<{ id: string; name: string; role: string }>());
      } catch (error) {
        logToolFailure(ctx, "list_my_companies", error);
        return toolError("The sign-in database didn't respond, so list_my_companies couldn't finish. Try again in a minute.");
      }
      const companies = rows.map((r) => ({
        name: r.name,
        role: r.role.split(",").some((x) => ["admin", "owner"].includes(x.trim())) ? "admin" : "member",
        current: r.id === ctx.orgId,
      }));
      const current = companies.find((c) => c.current)?.name ?? "this company";
      const text =
        `This connection works in ${current}. Your companies: ` +
        companies.map((c) => `${c.name} (${c.role})${c.current ? " [current]" : ""}`).join(", ") +
        `. ${RECONNECT}`;
      return { content: [{ type: "text", text }], structuredContent: { companies, how_to_switch: RECONNECT } };
    },
  );
}
