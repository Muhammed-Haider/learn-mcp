/// <reference types="vite/client" />
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { forTenant, withDb } from "../src/db/client";
import { copyDemoData } from "../scripts/lib/seed";
import { connectNewUser, type TestUser } from "./auth-helper";
import { type McpReply, mcpHttpRequest } from "./mcp-client";

// The tenant router (src/db/tenants.ts): a shared company's data is in the
// shared database under row-level security, a dedicated company's in its own
// database, and the tools can't tell which. In tests the dedicated database
// is a second database on the test branch (test/neon-test-branch.ts).

async function call(user: TestUser, name: string, args: Record<string, unknown>): Promise<{ status: number; reply: McpReply }> {
  const response = await exports.default.fetch(mcpHttpRequest("tools/call", { name, arguments: args }, 1, user.token));
  return { status: response.status, reply: (await response.json()) as McpReply };
}

async function companyOf(user: TestUser): Promise<string> {
  const row = await env.AUTH_DB.prepare("SELECT organizationId FROM member WHERE userId = ?").bind(user.userId).first<{ organizationId: string }>();
  return row!.organizationId;
}

const ordersIn = (ownerUrl: string, orgId: string) =>
  withDb(ownerUrl, async (db) => Number((await db.query("SELECT count(*) AS n FROM orders WHERE org_id = $1", [orgId])).rows[0].n));

const tenantRow = (orgId: string) =>
  withDb(env.OWNER_DATABASE_URL, async (db) => (await db.query("SELECT tier, db_binding FROM tenants WHERE org_id = $1", [orgId])).rows[0]);

// What `npm run db:tenant -- <org> dedicated HYPERDRIVE_DEDICATED_1` does:
// the owner registers the company as dedicated before its first call.
const makeDedicated = (orgId: string, binding = "HYPERDRIVE_DEDICATED_1") =>
  withDb(env.OWNER_DATABASE_URL, (db) =>
    db.query("INSERT INTO tenants (org_id, tier, db_binding) VALUES ($1, 'dedicated', $2)", [orgId, binding]),
  );

let shared: TestUser;
let sharedOrg: string;
let enterprise: TestUser;
let enterpriseOrg: string;

beforeAll(async () => {
  shared = await connectNewUser("Shared Co");
  enterprise = await connectNewUser("Enterprise Co");
  sharedOrg = await companyOf(shared);
  enterpriseOrg = await companyOf(enterprise);
  await makeDedicated(enterpriseOrg);
  // The same demo data for both, each in its own database.
  await withDb(env.OWNER_DATABASE_URL, (db) => copyDemoData(db, sharedOrg));
  await withDb(env.OWNER_DEDICATED_DATABASE_URL, (db) => copyDemoData(db, enterpriseOrg));
}, 180_000);

describe("a shared company", () => {
  it("is registered on the shared tier by its first call", async () => {
    const newcomer = await connectNewUser("Newcomer");
    const orgId = await companyOf(newcomer);
    expect(await tenantRow(orgId)).toBeUndefined();
    expect((await call(newcomer, "describe_schema", {})).status).toBe(200);
    expect(await tenantRow(orgId)).toEqual({ tier: "shared", db_binding: null });
  });

  it("reads and writes the shared database", async () => {
    const { reply } = await call(shared, "describe_schema", {});
    const tables = reply.result?.structuredContent?.tables as { name: string; rowsInYourCompany: number }[];
    expect(tables.find((t) => t.name === "orders")?.rowsInYourCompany).toBe(184);
    expect(await ordersIn(env.OWNER_DEDICATED_DATABASE_URL, sharedOrg)).toBe(0);
  });
});

describe("a dedicated company", () => {
  it("reads its own database, and its data is in no shared table", async () => {
    const { reply } = await call(enterprise, "describe_schema", {});
    const tables = reply.result?.structuredContent?.tables as { name: string; rowsInYourCompany: number }[];
    expect(tables.find((t) => t.name === "orders")?.rowsInYourCompany).toBe(184);
    expect(await ordersIn(env.OWNER_DATABASE_URL, enterpriseOrg)).toBe(0);
  });

  it("writes a new order into its own database only", async () => {
    const { reply } = await call(enterprise, "create_order", {
      customer: "Ayesha Traders",
      items: [{ product: "USB-C Cable 1m", quantity: 1 }],
    });
    expect(reply.result?.isError, JSON.stringify(reply.result?.content)).toBeFalsy();
    expect(await ordersIn(env.OWNER_DEDICATED_DATABASE_URL, enterpriseOrg)).toBe(185);
    expect(await ordersIn(env.OWNER_DATABASE_URL, enterpriseOrg)).toBe(0);
  });

  it("is refused, not sent to the shared database, when its binding isn't configured", async () => {
    const orphan = await connectNewUser("Orphan");
    await makeDedicated(await companyOf(orphan), "HYPERDRIVE_NOT_CONFIGURED");
    const response = await exports.default.fetch(mcpHttpRequest("tools/call", { name: "describe_schema", arguments: {} }, 1, orphan.token));
    expect(response.status).toBe(503);
  });
});

describe("the tenants table, as the Worker's own role", () => {
  it("won't let a request register its company as dedicated, or another company at all", async () => {
    const outsider = "router-test-outsider";
    const db = forTenant(env.HYPERDRIVE.connectionString, outsider);
    await expect(
      db((c) => c.query("INSERT INTO tenants (org_id, tier, db_binding) VALUES ($1, 'dedicated', 'HYPERDRIVE_DEDICATED_1')", [outsider]), { write: true }),
    ).rejects.toThrow(/row-level security/);
    await expect(
      db((c) => c.query("INSERT INTO tenants (org_id) VALUES ('someone-else')"), { write: true }),
    ).rejects.toThrow(/row-level security/);
  });

  it("won't let a request move its company to another tier", async () => {
    const db = forTenant(env.HYPERDRIVE.connectionString, sharedOrg);
    await expect(
      db((c) => c.query("UPDATE tenants SET tier = 'dedicated', db_binding = 'HYPERDRIVE_DEDICATED_1' WHERE org_id = $1", [sharedOrg]), { write: true }),
    ).rejects.toThrow(/permission denied/);
  });
});

// Read as text when the tests are built (the Workers runtime has no files).
const toolSources = import.meta.glob("../src/tools/*.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>;

describe("the tools", () => {
  it("don't know which tier or database they use", () => {
    expect(Object.keys(toolSources).length).toBeGreaterThan(5);
    for (const [file, source] of Object.entries(toolSources)) {
      expect(source, file).not.toMatch(/\btier\b|HYPERDRIVE|connectionString|tenants|cloudflare:workers/);
    }
  });
});
