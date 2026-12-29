import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { withDb } from "../src/db/client";
import { REASONS } from "../src/imports/check-rows";
import type { OrderImportMessage } from "../src/imports/message";
import { userStateFor } from "../src/state/for-user";
import { connectNewUser, connectToCompany, type TestUser } from "./auth-helper";
import { type McpReply, mcpHttpRequest } from "./mcp-client";

// get_import_status over /mcp, as Claude would call it. The owner writes each
// import straight into this run's throwaway Neon branch in the state the test
// needs; test/import-consumer.test.ts checks that the consumer gets it there.

let admin: TestUser;
let orgId: string;
let colleague: string; // another admin of the same company
let outsider: string; // an admin of another company

async function callTool(token: string, name: string, args: Record<string, unknown>): Promise<McpReply> {
  const response = await exports.default.fetch(mcpHttpRequest("tools/call", { name, arguments: args }, 1, token));
  return (await response.json()) as McpReply;
}
const status = (importId?: string, token = admin.token) => callTool(token, "get_import_status", importId ? { import_id: importId } : {});
const text = (reply: McpReply) => reply.result!.content[0]!.text;
const data = (reply: McpReply) => {
  expect(reply.result?.isError, JSON.stringify(reply)).toBeFalsy();
  return reply.result!.structuredContent as Record<string, any>; // any: each test reads only the fields it checks
};

// An import with `saved` orders from row 2 on, then the failed rows given.
async function makeImport(
  total: number,
  { saved = 0, failed = [], state = "queued", reason = null, hoursAgo = 0, hash = crypto.randomUUID() }: {
    saved?: number; failed?: [row: number, reason: string][]; state?: string; reason?: string | null; hoursAgo?: number; hash?: string;
  } = {},
): Promise<string> {
  return withDb(env.OWNER_DATABASE_URL, async (db) => {
    const id = (
      await db.query(
        `INSERT INTO imports (org_id, started_by, file_hash, total_rows, status, refused_reason, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, now() - make_interval(hours => $7)) RETURNING import_id::text`,
        [orgId, admin.userId, hash, total, state, reason, hoursAgo],
      )
    ).rows[0].import_id as string;
    await db.query(
      `INSERT INTO orders (org_id, order_no, customer_id, order_date, import_id, import_row)
       SELECT $1, 'SO-' || (10000 + (SELECT count(*) FROM orders WHERE org_id = $1) + n), (SELECT min(customer_id) FROM customers WHERE org_id = $1), '2026-01-05', $2::uuid, n + 1
         FROM generate_series(1, $3::int) AS n`,
      [orgId, id, saved],
    );
    await db.query("INSERT INTO import_failed_rows SELECT $1, $2::uuid, * FROM unnest($3::int[], $4::text[])", [orgId, id, failed.map(([row]) => row), failed.map(([, why]) => why)]);
    return id;
  });
}

beforeAll(async () => {
  const [first, second, other] = await Promise.all([connectNewUser("Status Admin"), connectNewUser("Status Colleague"), connectNewUser("Status Outsider")]);
  admin = first;
  outsider = other.token;
  orgId = (await env.AUTH_DB.prepare("SELECT organizationId FROM member WHERE userId = ?").bind(admin.userId).first<{ organizationId: string }>())!.organizationId;
  await env.AUTH_DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'admin', ?)")
    .bind(crypto.randomUUID(), orgId, second.userId, new Date().toISOString())
    .run();
  colleague = await connectToCompany(second, orgId);
  await withDb(env.OWNER_DATABASE_URL, (db) => db.query("INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Status Buyer', 'buyer@status.example', 'Lahore')", [orgId]));
}, 360_000);
beforeEach(async () => {
  const object = userStateFor({ orgId, userId: admin.userId, role: "admin", tier: "shared", requestId: "test" });
  await runInDurableObject(object, (_object, state) => state.storage.kv.delete("writes"));
});
afterEach(() => vi.restoreAllMocks());

describe("an import's progress", () => {
  it("says there is none before the first, then shows the latest unless an ID is given", async () => {
    expect(text(await status())).toMatch(/hasn't imported any orders/);
    const older = await makeImport(3, { saved: 3, hoursAgo: 2 });
    const latest = await makeImport(4, { saved: 1, failed: [[3, REASONS.quantity]] });
    const running = await status();
    expect(data(running)).toEqual({
      import_id: latest, status: "in_progress", finished: false, rows_total: 4, rows_done: 1, rows_failed: 1, rows_waiting: 2,
      started_at: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/),
      failures: [{ reason: REASONS.quantity, count: 1, rows: [3], rows_shortened: false }], failures_shortened: false,
    });
    expect(text(running)).toMatch(/still running.*15 seconds/);
    const finished = await status(older);
    expect(data(finished)).toMatchObject({ import_id: older, status: "finished", finished: true, rows_done: 3, rows_waiting: 0, failures: [] });
    expect(text(finished)).toBe("Import finished: 3 of 3 orders saved, 0 failed, 0 not handled.");
  });

  it("groups failures by reason, commonest first, and says to send only the failed rows", async () => {
    const id = await makeImport(5, { saved: 1, failed: [[3, REASONS.noCustomer], [4, REASONS.price], [5, REASONS.price], [6, REASONS.price]] });
    const reply = await status(id);
    expect(data(reply)).toMatchObject({
      status: "finished", rows_done: 1, rows_failed: 4,
      failures: [{ reason: REASONS.price, count: 3, rows: [4, 5, 6] }, { reason: REASONS.noCustomer, count: 1, rows: [3] }],
    });
    expect(text(reply)).toMatch(/ONLY those rows/);
    console.log(`example reply:\n${text(reply)}`);
  });

  it("stays small with 500 failed rows and more reasons than it lists", async () => {
    const sentences = Object.values(REASONS);
    // The longest reasons there can be: a problem in every column.
    const reasons = Array.from({ length: 8 }, (_, i) => [REASONS.date, REASONS.manyCustomers, sentences[i], REASONS.quantity, REASONS.price].join(" "));
    const id = await makeImport(500, { failed: Array.from({ length: 500 }, (_, i) => [i + 2, reasons[i % 8]!]) });
    const reply = await status(id);
    const result = data(reply);
    expect(result).toMatchObject({ rows_failed: 500, finished: true, failures_shortened: true });
    expect(result.failures).toHaveLength(5);
    expect(result.failures[0]).toMatchObject({ rows_shortened: true });
    expect(result.failures[0].rows).toHaveLength(10);
    const size = JSON.stringify(reply.result).length;
    console.log(`reply with 500 failures: ${size} characters`);
    expect(size).toBeLessThan(8_000);
  });

  it("says an import may not have reached the queue, and how to continue it", async () => {
    const reply = await status(await makeImport(2, { state: "sending" }));
    expect(data(reply)).toMatchObject({ status: "not_confirmed", finished: false });
    expect(text(reply)).toMatch(/same CSV.*imports nothing twice/);
  });
});

describe("who can see an import", () => {
  it("gives a colleague and another company the same answer as for a made-up ID", async () => {
    const id = await makeImport(1, { saved: 1 });
    const replies = await Promise.all([status(id, colleague), status(id, outsider), status(crypto.randomUUID())]);
    for (const reply of replies) expect(reply.result?.isError).toBe(true);
    expect(new Set(replies.map(text)).size).toBe(1);
  });

  it("shows a demoted user that their import was refused, and why", async () => {
    const why = "The person who started this import is no longer a company admin, so the rest of it was stopped.";
    const id = await makeImport(3, { saved: 1, state: "refused", reason: why });
    const setRole = (role: string) => env.AUTH_DB.prepare("UPDATE member SET role = ? WHERE userId = ? AND organizationId = ?").bind(role, admin.userId, orgId).run();
    await setRole("member");
    try {
      const reply = await status(id);
      expect(data(reply)).toMatchObject({ status: "refused", finished: true, refused_reason: why, rows_done: 1, rows_waiting: 2 });
      expect(text(reply)).toContain(why);
    } finally {
      await setRole("owner");
    }
  });
});

describe("an import that is unfinished after a day", () => {
  it("is sent again under the same ID when the same CSV comes back, but not before", async () => {
    const sent: OrderImportMessage[] = [];
    const sendBatch = async (messages: Iterable<MessageSendRequest<OrderImportMessage>>) => void sent.push(...[...messages].map((m) => m.body));
    vi.spyOn(env.ORDER_IMPORTS, "sendBatch").mockImplementation(sendBatch as unknown as typeof env.ORDER_IMPORTS.sendBatch);
    const csv = "order_date,customer,product,quantity,unit_price\n2026-01-05,Status Buyer,Lost Product,1,1\n2026-01-06,Status Buyer,Lost Product,1,1";
    const start = async () => data(await callTool(admin.token, "bulk_import_orders", { csv }));
    const age = (importId: string, hours: number) =>
      withDb(env.OWNER_DATABASE_URL, (db) => db.query("UPDATE imports SET created_at = now() - make_interval(hours => $2) WHERE import_id = $1", [importId, hours]));

    const { import_id } = await start();
    await age(import_id, 23);
    expect(await start()).toMatchObject({ import_id, already_started: true });
    expect(sent).toHaveLength(1);
    expect(text(await status(import_id))).toMatch(/still running/);

    await age(import_id, 25);
    expect(text(await status(import_id))).toMatch(/stuck for more than a day.*same CSV/);
    expect(await start()).toMatchObject({ import_id, already_started: true });
    expect(sent.map((m) => m.importId)).toEqual([import_id, import_id]);

    // Finished: however old it is, nothing is sent again.
    await withDb(env.OWNER_DATABASE_URL, (db) =>
      db.query(
        `WITH o AS (INSERT INTO orders (org_id, order_no, customer_id, order_date, import_id, import_row)
                    SELECT $1, 'SO-90001', min(customer_id), '2026-01-05', $2::uuid, 2 FROM customers WHERE org_id = $1)
         INSERT INTO import_failed_rows VALUES ($1, $2::uuid, 3, 'test')`,
        [orgId, import_id],
      ),
    );
    await start();
    expect(sent).toHaveLength(2);
  });
});
