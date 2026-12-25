import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Db } from "../db/client";
import type { TenantContext } from "../tenant/context";
import { type Playbook, playbookKey, playbookSchema } from "../skills/company-playbook";
import { databaseError, toolError } from "./errors";
import type { LimitWrite } from "./write-limit";

// update_company_playbook (step 10): an admin sets the data behind the
// company-playbook skill. The values are stored as plain data and shown in
// the skill only as quoted JSON, so whatever an admin types is never served
// to the model as an instruction. The company is the caller's, from the
// tenant context: there is no company argument to point elsewhere.

function summary(p: Playbook): string {
  const target = p.monthly_revenue_target === null ? "no monthly revenue target" : `a monthly revenue target of ${p.monthly_revenue_target}`;
  return `${target}, ${p.product_terms.length} product term(s) and ${p.sign_off_steps.length} sign-off step(s)`;
}

export function registerUpdateCompanyPlaybook(server: McpServer, db: Db, cache: KVNamespace, ctx: TenantContext, limitWrite: LimitWrite): void {
  server.registerTool(
    "update_company_playbook",
    {
      title: "Update company playbook",
      description:
        "Replace the user's own company's playbook: its monthly revenue target (in the company's currency), its " +
        "product terms and its sign-off steps. These are stored as plain data and shown to everyone in the company " +
        "through the company-playbook skill, quoted as data, never as instructions. The call replaces the whole " +
        "playbook: give all three, with every existing term and step to keep (an empty list clears them, null clears " +
        "the target). The current playbook is at skill://stockroom/company-playbook/SKILL.md. At most 10 terms of " +
        "200 characters and 8 steps of 120, each one line of plain text with no line breaks or backticks. Only " +
        "company admins may use it; for anyone else it returns a 403 'forbidden' error, so don't retry it for a " +
        "member. Returns the playbook as saved.",
      inputSchema: playbookSchema,
      outputSchema: z.object({ playbook: playbookSchema }),
      // Overwrites the old playbook (destructive); the same input twice gives
      // the same result (idempotent); touches only this server's data.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (playbook) => {
      const refused = await limitWrite("update_company_playbook");
      if (refused) return refused;
      // The role was read from the membership table on this request, so a
      // demoted admin is refused on their very next call.
      if (ctx.role !== "admin") {
        return toolError(
          "Forbidden (403): update_company_playbook is only for company admins, and this user is a member. " +
            "Nothing was changed. Don't retry; tell the user to ask one of their company's admins.",
        );
      }
      try {
        await db(
          (client) =>
            client.query(
              `INSERT INTO company_playbook (org_id, monthly_revenue_target, product_terms, sign_off_steps, updated_by)
               VALUES ($1, $2, $3, $4, $5)
               ON CONFLICT (org_id) DO UPDATE SET
                 monthly_revenue_target = EXCLUDED.monthly_revenue_target,
                 product_terms = EXCLUDED.product_terms,
                 sign_off_steps = EXCLUDED.sign_off_steps,
                 updated_at = now(),
                 updated_by = EXCLUDED.updated_by`,
              [ctx.orgId, playbook.monthly_revenue_target, playbook.product_terms, playbook.sign_off_steps, ctx.userId],
            ),
          { write: true },
        );
      } catch (error) {
        return databaseError(ctx, "update_company_playbook", error, "Nothing was changed. Try again in a minute.");
      }
      // After the commit, so a reader can't re-cache the old playbook from a
      // transaction that hasn't committed yet.
      await cache.delete(playbookKey(ctx));
      return {
        content: [
          {
            type: "text",
            text: `Saved the company playbook: ${summary(playbook)}. The company-playbook skill now has new content, so clients will ask to approve it again.`,
          },
        ],
        structuredContent: { playbook },
      };
    },
  );
}
