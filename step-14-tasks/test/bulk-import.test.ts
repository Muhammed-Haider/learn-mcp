import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { forTenant, withDb } from "../src/db/client";
import type { OrderImportMessage } from "../src/imports/message";
import { userStateFor } from "../src/state/for-user";
import { connectNewUser, connectToCompany, type TestUser } from "./auth-helper";
import { type McpReply, mcpHttpRequest } from "./mcp-client";

// bulk_import_orders over /mcp, as Claude would call it, against this run's
// throwaway Neon branch. Only the queue's sendBatch is replaced, so a test can
// read what was sent, or make sending fail. The reading of the CSV itself is
// tested in import-csv.test.ts.

const HEADER = "order_date,customer,product,quantity,unit_price";
const csvOf = (label: string, count: number) =>
  [HEADER, ...Array.from({ length: count }, (_, i) => `2026-01-05,${label},USB-C Cable 1m,${i + 1},450`)].join("\n");

async function importAs(token: string, csv: string): Promise<McpReply> {
  const response = await exports.default.fetch(mcpHttpRequest("tools/call", { name: "bulk_import_orders", arguments: { csv } }, 1, token));
  return (await response.json()) as McpReply;
}
const data = (reply: McpReply) => {
  expect(reply.result?.isError, JSON.stringify(reply)).toBeFalsy();
  return reply.result?.structuredContent as { import_id: string; rows_queued: number; messages: number; already_started: boolean };
};
const errorText = (reply: McpReply) => (reply.result?.isError ? reply.result.content[0]!.text : "");

let admin: TestUser;
let orgId: string;
let secondToken: string; // another admin of the same company
let memberToken: string;
let sent: OrderImportMessage[];
const sendBatch = vi.fn(async (messages: Iterable<MessageSendRequest<OrderImportMessage>>) => {
  sent.push(...[...messages].map((m) => m.body));
  return { metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } };
});

const importsOf = (org: string) =>
  withDb(env.OWNER_DATABASE_URL, async (db) =>
    (
      await db.query<{ import_id: string; started_by: string; status: string; total_rows: number }>(
        "SELECT import_id::text, started_by, status, total_rows FROM imports WHERE org_id = $1 ORDER BY created_at",
        [org],
      )
    ).rows,
  );

beforeAll(async () => {
  const [first, second, member] = await Promise.all([connectNewUser("Import Admin"), connectNewUser("Second Admin"), connectNewUser("Import Member")]);
  admin = first;
  const row = await env.AUTH_DB.prepare("SELECT organizationId FROM member WHERE userId = ?").bind(admin.userId).first<{ organizationId: string }>();
  orgId = row!.organizationId;
  // Both join the admin's company, as an accepted invitation would leave it.
  for (const [user, role] of [[second, "admin"], [member, "member"]] as const) {
    await env.AUTH_DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)")
      .bind(crypto.randomUUID(), orgId, user.userId, role, new Date().toISOString())
      .run();
  }
  [secondToken, memberToken] = await Promise.all([connectToCompany(second, orgId), connectToCompany(member, orgId)]);
}, 360_000);

beforeEach(async () => {
  sent = [];
  sendBatch.mockClear();
  vi.spyOn(env.ORDER_IMPORTS, "sendBatch").mockImplementation(sendBatch as unknown as typeof env.ORDER_IMPORTS.sendBatch);
  const object = userStateFor({ orgId, userId: admin.userId, role: "admin", tier: "shared", requestId: "test" });
  await runInDurableObject(object, (_object, state) => state.storage.kv.delete("writes"));
});
afterEach(() => vi.restoreAllMocks());

describe("starting an import", () => {
  it("records it and sends 120 rows as 50, 50 and 20, each with the verified company and user", async () => {
    const result = data(await importAs(admin.token, csvOf("Start", 120)));
    expect(result).toEqual({ import_id: expect.any(String), rows_queued: 120, messages: 3, already_started: false });
    expect(sendBatch).toHaveBeenCalledTimes(1);
    expect(sent.map((m) => m.rows.length)).toEqual([50, 50, 20]);
    for (const message of sent) {
      expect(message).toMatchObject({ v: 1, importId: result.import_id });
      // Exactly these three: a role here would be out of date by the time it is used.
      expect(message.tenant).toEqual({ orgId, userId: admin.userId, requestId: expect.any(String) });
    }
    expect(await importsOf(orgId)).toContainEqual({ import_id: result.import_id, started_by: admin.userId, status: "queued", total_rows: 120 });
  });

  it("refuses a member, and a bad file, and records nothing", async () => {
    const before = await importsOf(orgId);
    expect(errorText(await importAs(memberToken, csvOf("Member", 1)))).toContain("Forbidden (403)");
    expect(errorText(await importAs(admin.token, "customer,product\nPrivate Buyer,Mouse"))).toMatch(/missing: order_date, quantity, unit_price.*Nothing was imported/);
    expect(await importsOf(orgId)).toEqual(before);
    expect(sendBatch).not.toHaveBeenCalled();
  });
});

describe("the same file again", () => {
  it("returns the first import and queues nothing new", async () => {
    const first = data(await importAs(admin.token, csvOf("Again", 3)));
    // Saved with Windows line endings and an extra empty line: still the same orders.
    const again = data(await importAs(admin.token, `${csvOf("Again", 3).replaceAll("\n", "\r\n")}\r\n\r\n`));
    expect(again).toEqual({ ...first, already_started: true });
    expect(sendBatch).toHaveBeenCalledTimes(1);
  });

  it("starts one import when two identical calls arrive together", async () => {
    const [one, two] = await Promise.all([importAs(admin.token, csvOf("Together", 2)), importAs(admin.token, csvOf("Together", 2))]);
    expect(data(one!).import_id).toBe(data(two!).import_id);
    // The messages may go out twice, but always under the same id.
    expect(new Set(sent.map((m) => m.importId)).size).toBe(1);
  });

  it("continues the same import after sending failed, instead of losing or repeating it", async () => {
    sendBatch.mockRejectedValueOnce(new Error("simulated queue outage"));
    const failed = errorText(await importAs(admin.token, csvOf("Outage", 2)));
    expect(failed).toMatch(/same CSV.*imports nothing twice/);
    expect(failed).not.toMatch(/simulated|Outage/);
    const waiting = (await importsOf(orgId)).at(-1)!;
    expect(waiting.status).toBe("sending");

    expect(data(await importAs(admin.token, csvOf("Outage", 2)))).toMatchObject({ import_id: waiting.import_id, already_started: true });
    expect(sent.map((m) => m.importId)).toEqual([waiting.import_id]);
    expect((await importsOf(orgId)).at(-1)).toEqual({ ...waiting, status: "queued" });
  });

  it("tells another admin it was already imported, without its ID", async () => {
    const { import_id } = data(await importAs(admin.token, csvOf("Shared", 2)));
    const reply = await importAs(secondToken, csvOf("Shared", 2));
    expect(errorText(reply)).toMatch(/Another admin/);
    expect(JSON.stringify(reply)).not.toContain(import_id);
    expect(sendBatch).toHaveBeenCalledTimes(1);
  });

  it("starts afresh when every row failed or the import was refused, but not when only some rows failed", async () => {
    const fail = (importId: string, row: number) =>
      withDb(env.OWNER_DATABASE_URL, (db) => db.query("INSERT INTO import_failed_rows VALUES ($1, $2, $3, 'test')", [orgId, importId, row]));
    const first = data(await importAs(admin.token, csvOf("Failed", 2)));
    await fail(first.import_id, 2);
    expect(data(await importAs(admin.token, csvOf("Failed", 2))).import_id).toBe(first.import_id);

    await fail(first.import_id, 3);
    const second = data(await importAs(admin.token, csvOf("Failed", 2)));
    expect(second).toMatchObject({ already_started: false });
    expect(second.import_id).not.toBe(first.import_id);
    expect((await importsOf(orgId)).find((i) => i.import_id === first.import_id)?.status).toBe("replaced");

    await withDb(env.OWNER_DATABASE_URL, (db) => db.query("UPDATE imports SET status = 'refused' WHERE org_id = $1 AND import_id = $2", [orgId, second.import_id]));
    expect(data(await importAs(admin.token, csvOf("Failed", 2)))).toMatchObject({ already_started: false });
  });
});

describe("what the database allows the Worker", () => {
  it("hides imports from other companies, and lets only the status and reason change", async () => {
    const { import_id } = data(await importAs(admin.token, csvOf("Rules", 1)));
    const connector = env.HYPERDRIVE.connectionString;
    const seenByOther = await forTenant(connector, "another-company")((db) => db.query("SELECT 1 FROM imports"));
    expect(seenByOther.rowCount).toBe(0);

    const asCompany = (sql: string, params: unknown[]) => forTenant(connector, orgId)((db) => db.query(sql, params), { write: true });
    await expect(asCompany("UPDATE imports SET started_by = 'someone-else' WHERE import_id = $1", [import_id])).rejects.toThrow(/permission denied/);
    await expect(asCompany("DELETE FROM imports WHERE import_id = $1", [import_id])).rejects.toThrow(/permission denied/);
    await expect(asCompany("INSERT INTO imports (org_id, started_by, file_hash, total_rows) VALUES ('another-company', 'x', 'x', 1)", [])).rejects.toThrow(/row-level security/);
  });

  it("can't record one row of an import as two orders", async () => {
    const { import_id } = data(await importAs(admin.token, csvOf("Unique", 1)));
    await expect(
      withDb(env.OWNER_DATABASE_URL, async (db) => {
        await db.query("BEGIN");
        try {
          const customer = (await db.query("INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Import Test', 'import@example.com', 'Lahore') RETURNING customer_id", [orgId])).rows[0].customer_id;
          for (const orderNo of ["SO-8001", "SO-8002"]) {
            await db.query("INSERT INTO orders (org_id, order_no, customer_id, order_date, import_id, import_row) VALUES ($1, $2, $3, '2026-01-05', $4, 2)", [orgId, orderNo, customer, import_id]);
          }
        } finally {
          await db.query("ROLLBACK");
        }
      }),
    ).rejects.toThrow(/orders_org_id_import_row_key/);
  });
});
