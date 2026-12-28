import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Db } from "../db/client";
import { type TenantContext, tenantKey } from "../tenant/context";
import { databaseError, toolError } from "./errors";
import type { LimitWrite } from "./write-limit";

// Each company's own settings (book lesson 19.11): stored in Neon under
// row-level security (db/migrations/0008), cached in Workers KV under
// org:<orgId>:settings, so most reads skip the database.
//
// The cache key comes from tenantKey(ctx, ...), so it always starts with the
// caller's company: one company's cached settings can never be handed to
// another. An update deletes the key, and every entry also expires after
// five minutes. KV is eventually consistent: another location may serve the
// old value for up to about a minute after an update.

const CACHE_SECONDS = 300;

const settingsSchema = z.object({
  currency: z.string(),
  fiscal_year_start_month: z.number(),
  sales_threshold: z.number(),
  updated_at: z.string(),
});
type Settings = z.infer<typeof settingsSchema>;

const SELECT_SETTINGS = `SELECT currency, fiscal_year_start_month, sales_threshold::float8 AS sales_threshold,
                                to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS updated_at
                           FROM company_settings WHERE org_id = $1`;

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

function describe(s: Settings): string {
  return (
    `Currency ${s.currency}; the fiscal year starts in ${MONTHS[s.fiscal_year_start_month - 1]}; ` +
    `orders of ${s.sales_threshold.toLocaleString("en-US")} ${s.currency} or more pass the sales threshold.`
  );
}

const NO_SETTINGS =
  "This company has no settings yet. A company admin can set all three (currency, fiscal year start month and " +
  "sales threshold) with update_company_settings. No default is assumed.";

export function registerCompanySettings(server: McpServer, db: Db, cache: KVNamespace, ctx: TenantContext, limitWrite: LimitWrite): void {
  const key = tenantKey(ctx, "settings");

  server.registerTool(
    "get_company_settings",
    {
      title: "Get company settings",
      description:
        "Get the user's own company's settings: its currency, the month its fiscal year starts, and its sales threshold " +
        "(the order value at or above which an order needs attention). Every amount the other tools return is in this " +
        "currency, so read it before quoting money. Takes no input. Any member may use it.",
      inputSchema: z.object({}),
      outputSchema: z.object({ settings: settingsSchema.nullable(), from_cache: z.boolean() }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      const cached = await cache.get<Settings>(key, "json");
      if (cached) {
        return { content: [{ type: "text", text: describe(cached) }], structuredContent: { settings: cached, from_cache: true } };
      }
      let settings: Settings | undefined;
      try {
        settings = await db(async (client) => (await client.query<Settings>(SELECT_SETTINGS, [ctx.orgId])).rows[0]);
      } catch (error) {
        return databaseError(ctx, "get_company_settings", error, "Try again in a minute.");
      }
      if (!settings) {
        return { content: [{ type: "text", text: NO_SETTINGS }], structuredContent: { settings: null, from_cache: false } };
      }
      // Only real settings are cached; "none yet" is not, so the first
      // update shows at once.
      await cache.put(key, JSON.stringify(settings), { expirationTtl: CACHE_SECONDS });
      return { content: [{ type: "text", text: describe(settings) }], structuredContent: { settings, from_cache: false } };
    },
  );

  server.registerTool(
    "update_company_settings",
    {
      title: "Update company settings",
      description:
        "Change the user's own company's settings. Only company admins may use it; for anyone else it returns a 403 " +
        "'forbidden' error, so don't retry it for a member. Give only the settings to change. The very first time, " +
        "when the company has no settings yet, all three are needed. Returns the settings as saved.",
      inputSchema: z.object({
        currency: z
          .string()
          .regex(/^[A-Z]{3}$/, "Give the currency as a three-letter ISO 4217 code in capitals, such as PKR or USD.")
          .optional()
          .describe("Three-letter ISO 4217 currency code in capitals, such as PKR, USD or AED."),
        fiscal_year_start_month: z
          .number()
          .int("Give the month as a whole number from 1 (January) to 12 (December).")
          .min(1, "The month must be from 1 (January) to 12 (December).")
          .max(12, "The month must be from 1 (January) to 12 (December).")
          .optional()
          .describe("The month the fiscal year starts, 1 (January) to 12 (December). Pakistan's starts in July (7)."),
        sales_threshold: z
          .number()
          .min(0, "The sales threshold can't be negative.")
          .max(1_000_000_000_000, "The sales threshold is too large.")
          .optional()
          .describe("The order value, in the company's currency, at or above which an order needs attention."),
      }),
      outputSchema: z.object({ settings: settingsSchema }),
      // Changes a setting in place (not read-only); setting the same values
      // twice leaves the same result (idempotent); nothing is deleted.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ currency, fiscal_year_start_month, sales_threshold }) => {
      const refused = await limitWrite("update_company_settings");
      if (refused) return refused;
      // The role was read from the membership table on this request.
      if (ctx.role !== "admin") {
        return toolError(
          "Forbidden (403): update_company_settings is only for company admins, and this user is a member. " +
            "Don't retry; tell the user to ask one of their company's admins.",
        );
      }
      if (currency === undefined && fiscal_year_start_month === undefined && sales_threshold === undefined) {
        return toolError("Nothing to change: give at least one of currency, fiscal_year_start_month or sales_threshold.");
      }
      let saved: Settings | null;
      try {
        saved = await db(
          async (client) => {
            const existing = (await client.query<Settings>(SELECT_SETTINGS, [ctx.orgId])).rows[0];
            if (!existing && (currency === undefined || fiscal_year_start_month === undefined || sales_threshold === undefined)) {
              return null;
            }
            await client.query(
              `INSERT INTO company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by)
               VALUES ($1, $2, $3, $4, $5)
               ON CONFLICT (org_id) DO UPDATE SET
                 currency = EXCLUDED.currency,
                 fiscal_year_start_month = EXCLUDED.fiscal_year_start_month,
                 sales_threshold = EXCLUDED.sales_threshold,
                 updated_at = now(),
                 updated_by = EXCLUDED.updated_by`,
              [
                ctx.orgId,
                currency ?? existing!.currency,
                fiscal_year_start_month ?? existing!.fiscal_year_start_month,
                sales_threshold ?? existing!.sales_threshold,
                ctx.userId,
              ],
            );
            return (await client.query<Settings>(SELECT_SETTINGS, [ctx.orgId])).rows[0]!;
          },
          { write: true },
        );
      } catch (error) {
        return databaseError(ctx, "update_company_settings", error, "Nothing was changed. Try again in a minute.");
      }
      if (!saved) {
        return toolError(
          "This company has no settings yet, so the first update needs all three: currency, fiscal_year_start_month " +
            "and sales_threshold. Ask the user for the missing ones.",
        );
      }
      // After the database commit, so a reader can't re-cache the old value
      // from a transaction that hasn't committed yet.
      await cache.delete(key);
      return { content: [{ type: "text", text: `Saved. ${describe(saved)}` }], structuredContent: { settings: saved } };
    },
  );
}
