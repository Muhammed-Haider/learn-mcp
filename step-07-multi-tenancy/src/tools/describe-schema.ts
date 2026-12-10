import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "../tenant/context";
import type { Db } from "../db/client";
import { databaseError } from "./errors";

// Describes the sales tables, read live from Postgres's own catalogue, so the
// answer can never drift from the real schema. Row counts are the caller's
// company only.

// The tables the model may know about, with a one-line purpose each. The
// staging tables are left out: they are the import, not the design.
const TABLES = {
  categories: "Product groups such as Cables or Audio; each stored once per company.",
  customers: "The shops a company sells to: name, email and city, each stored once.",
  products: "The catalogue: name, category and today's list price.",
  orders: "One row per order: its number, date and customer.",
  order_items:
    "One row per product on an order: quantity and unit_price, the price actually paid that day. " +
    "unit_price is a deliberate copy of the price at the time of sale, so old orders keep their real price when list_price changes.",
} as const;
const TABLE_NAMES = Object.keys(TABLES);

const tableSchema = z.object({
  name: z.string(),
  purpose: z.string(),
  rowsInYourCompany: z.number(),
  columns: z.array(z.object({ name: z.string(), type: z.string(), nullable: z.boolean() })),
  constraints: z.array(z.string()),
});

export function registerDescribeSchema(server: McpServer, db: Db, ctx: TenantContext): void {
  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales database",
      description:
        "Describe the sales database's design: its five tables, their columns, primary and foreign keys, and constraints, " +
        "plus how many rows the user's own company has in each. Use it when the user asks how the data is organised, " +
        "what a table holds, how tables connect, or why the design is normalized. Takes no input.",
      inputSchema: z.object({}),
      outputSchema: z.object({ tables: z.array(tableSchema) }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      try {
        const tables = await db(async (client) => {
          const columns = await client.query<{ table_name: string; column_name: string; data_type: string; is_nullable: string }>(
            `SELECT table_name, column_name, data_type, is_nullable
               FROM information_schema.columns
              WHERE table_schema = 'public' AND table_name = ANY($1)
              ORDER BY table_name, ordinal_position`,
            [TABLE_NAMES],
          );
          const constraints = await client.query<{ table_name: string; definition: string }>(
            `SELECT c.conrelid::regclass::text AS table_name, pg_get_constraintdef(c.oid) AS definition
               FROM pg_constraint c
              WHERE c.connamespace = 'public'::regnamespace
                AND c.conrelid::regclass::text = ANY($1)
                AND c.contype IN ('p', 'f', 'u', 'c')
              ORDER BY c.contype DESC, c.conname`,
            [TABLE_NAMES],
          );
          // Counts for the caller's company only.
          const counts = await client.query<Record<string, number>>(
            `SELECT (SELECT count(*) FROM categories  WHERE org_id = $1)::int AS categories,
                    (SELECT count(*) FROM customers   WHERE org_id = $1)::int AS customers,
                    (SELECT count(*) FROM products    WHERE org_id = $1)::int AS products,
                    (SELECT count(*) FROM orders      WHERE org_id = $1)::int AS orders,
                    (SELECT count(*) FROM order_items WHERE org_id = $1)::int AS order_items`,
            [ctx.orgId],
          );
          return Object.entries(TABLES).map(([name, purpose]) => ({
            name,
            purpose,
            rowsInYourCompany: counts.rows[0]?.[name] ?? 0,
            columns: columns.rows
              .filter((c) => c.table_name === name)
              .map((c) => ({ name: c.column_name, type: c.data_type, nullable: c.is_nullable === "YES" })),
            constraints: constraints.rows.filter((c) => c.table_name === name).map((c) => c.definition),
          }));
        });

        const text =
          "Sales database (3NF; every key starts with org_id, the company):\n" +
          tables
            .map(
              (t) =>
                `- ${t.name} (${t.rowsInYourCompany} rows): ${t.columns.map((c) => c.name).join(", ")}. ${t.purpose}\n` +
                t.constraints.map((c) => `    ${c}`).join("\n"),
            )
            .join("\n");
        return { content: [{ type: "text", text }], structuredContent: { tables } };
      } catch (error) {
        return databaseError(ctx, "describe_schema", error, "Try the same call again in a few seconds.");
      }
    },
  );
}
