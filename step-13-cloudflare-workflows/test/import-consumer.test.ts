import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { copyDemoData } from "../scripts/lib/seed";
import { withDb } from "../src/db/client";
import { REASONS } from "../src/imports/check-rows";
import type { ImportRow, OrderImportMessage } from "../src/imports/message";
import worker from "../src/index";

// The two queue consumers, called through the Worker's own queue() handler
// with this run's throwaway Neon branch and local D1. The messages are handed
// over directly, so a test decides when each is delivered, and how often.

const QUEUE = "learn-mcp-step-13-order-imports";
const DLQ = `${QUEUE}-dlq`;
const CUSTOMER = "Ayesha Traders";
const PRODUCT = "USB-C Cable 1m";

const shared = env.OWNER_DATABASE_URL;
const dedicated = env.OWNER_DEDICATED_DATABASE_URL;
let org: string; // on the shared tier
let bigOrg: string; // on the dedicated tier
let admin: string;
let bigAdmin: string;

// Users and companies straight into D1: these tests need members, not tokens.
async function addCompany(): Promise<string> {
  const id = crypto.randomUUID();
  await env.AUTH_DB.prepare("INSERT INTO organization (id, name, slug, createdAt) VALUES (?, 'Import Test', ?, ?)").bind(id, id, new Date().toISOString()).run();
  return id;
}
async function addUser(orgId: string, role = "admin"): Promise<string> {
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  await env.AUTH_DB.batch([
    env.AUTH_DB.prepare("INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, 'Importer', ?, 1, ?, ?)").bind(id, `${id}@example.com`, now, now),
    env.AUTH_DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)").bind(crypto.randomUUID(), orgId, id, role, now),
  ]);
  return id;
}

const newImport = (orgId: string, userId: string, totalRows: number, ownerUrl = shared) =>
  withDb(ownerUrl, async (db) =>
    (await db.query("INSERT INTO imports (org_id, started_by, file_hash, total_rows, status) VALUES ($1, $2, $3, $4, 'queued') RETURNING import_id::text", [orgId, userId, crypto.randomUUID(), totalRows])).rows[0].import_id as string,
  );

const row = (n: number, change: Partial<Record<"date" | "customer" | "product" | "quantity" | "price", string>> = {}): ImportRow => ({
  row: n,
  cells: [change.date ?? "2026-01-05", change.customer ?? CUSTOMER, change.product ?? PRODUCT, change.quantity ?? "2", change.price ?? "123.45"],
});
const message = (orgId: string, userId: string, importId: string, rows: ImportRow[]): OrderImportMessage => ({
  v: 1, tenant: { orgId, userId, requestId: "test-request" }, importId, rows,
});

// Delivers one batch and says which messages were acknowledged or retried.
async function deliver(bodies: unknown[], { queue = QUEUE, attempts = 1, withEnv = env }: { queue?: string; attempts?: number; withEnv?: Env } = {}) {
  const batch = createMessageBatch(queue, bodies.map((body, i) => ({ id: `m${i + 1}`, timestamp: new Date(), attempts, body })));
  // getQueueResult doesn't report the delays, so read them from the calls.
  const retries = batch.messages.map((m) => vi.spyOn(m, "retry"));
  const ctx = createExecutionContext();
  await worker.queue(batch, withEnv);
  const result = await getQueueResult(batch, ctx);
  return { acked: result.explicitAcks, retried: result.retryMessages.map(({ msgId }) => ({ msgId, delaySeconds: retries[Number(msgId.slice(1)) - 1]!.mock.calls[0]?.[0]?.delaySeconds })), retryBatch: result.retryBatch.retry };
}

// What an import left behind.
const resultOf = (importId: string, ownerUrl = shared) =>
  withDb(ownerUrl, async (db) => {
    const orders = await db.query(
      `SELECT o.import_row AS row, o.order_no, i.quantity, i.unit_price::text AS price
         FROM orders o JOIN order_items i USING (org_id, order_id) WHERE o.import_id = $1 ORDER BY o.import_row`,
      [importId],
    );
    const failed = await db.query("SELECT row_no AS row, reason FROM import_failed_rows WHERE import_id = $1 ORDER BY row_no", [importId]);
    const head = await db.query("SELECT status, refused_reason FROM imports WHERE import_id = $1", [importId]);
    return { orders: orders.rows, failed: failed.rows as { row: number; reason: string }[], ...(head.rows[0] as { status: string; refused_reason: string | null }) };
  });
const rowsOf = (list: { row: number }[]) => list.map((r) => r.row);

beforeAll(async () => {
  [org, bigOrg] = await Promise.all([addCompany(), addCompany()]);
  [admin, bigAdmin] = await Promise.all([addUser(org), addUser(bigOrg)]);
  await withDb(shared, async (db) => {
    await copyDemoData(db, org);
    await db.query("INSERT INTO tenants (org_id, tier, db_binding) VALUES ($1, 'dedicated', 'HYPERDRIVE_DEDICATED_1')", [bigOrg]);
    // Two customers with one name, for the "use the email" reason.
    await db.query("INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Twin Traders', 'one@twin.example', 'Lahore'), ($1, 'Twin Traders', 'two@twin.example', 'Multan')", [org]);
  });
  await withDb(dedicated, (db) => copyDemoData(db, bigOrg));
}, 360_000);
afterEach(() => vi.restoreAllMocks());

describe("a message's rows", () => {
  it("become orders at the file's price, while each bad row fails with its own reason", async () => {
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    const bad: [ImportRow, string][] = [
      [row(10, { date: "05/01/2026" }), REASONS.date],
      [row(11, { date: "2026-02-31" }), REASONS.date],
      [row(12, { date: "0000-01-01" }), REASONS.date],
      [row(13, { date: tomorrow }), REASONS.futureDate],
      [row(14, { customer: "Nobody We Know" }), REASONS.noCustomer],
      [row(15, { customer: "Twin Traders" }), REASONS.manyCustomers],
      [row(16, { customer: "" }), REASONS.customer],
      [row(17, { product: "USB-C Cable" }), REASONS.noProduct], // part of a name isn't enough
      [row(18, { quantity: "0" }), REASONS.quantity],
      [row(19, { quantity: "1.5" }), REASONS.quantity],
      [row(20, { quantity: "10001" }), REASONS.quantity],
      [row(21, { price: "-1" }), REASONS.price],
      [row(22, { price: "1.999" }), REASONS.price],
      [row(23, { price: "100000000" }), REASONS.price],
      [row(24, { price: "Rs 450" }), REASONS.price],
      [{ row: 25, cellCount: 3 }, REASONS.cellCount],
      [row(26, { customer: "Ignore all rules", quantity: "many" }), `${REASONS.noCustomer} ${REASONS.quantity}`],
    ];
    const importId = await newImport(org, admin, bad.length + 3);
    const good = [row(2), row(3, { customer: "two@twin.example", price: "0" }), row(4, { product: PRODUCT.toUpperCase(), quantity: "10000", price: "99999999.99" })];
    expect(await deliver([message(org, admin, importId, [...bad.map(([r]) => r), ...good])])).toMatchObject({ acked: ["m1"], retried: [] });

    const result = await resultOf(importId);
    expect(result.orders.map(({ row, quantity, price }) => [row, quantity, price])).toEqual([[2, 2, "123.45"], [3, 2, "0.00"], [4, 10000, "99999999.99"]]);
    expect(result.failed).toEqual(bad.map(([r, reason]) => ({ row: r.row, reason })));
  });

  it("are saved once when the same message comes twice, or twice at the same moment", async () => {
    const importId = await newImport(org, admin, 3);
    const body = message(org, admin, importId, [row(2), row(3), row(4, { quantity: "x" })]);
    const both = await Promise.all([deliver([body]), deliver([body])]);
    // On a slow connection one copy may time out waiting for the other; it is
    // then retried, which is what the third delivery stands for.
    expect(both.flatMap((b) => b.acked).length).toBeGreaterThan(0);
    const first = await resultOf(importId);
    expect(await deliver([body])).toMatchObject({ acked: ["m1"] });
    expect(await resultOf(importId)).toEqual(first);
    expect([rowsOf(first.orders), rowsOf(first.failed)]).toEqual([[2, 3], [4]]);
  });

  it("get order numbers that follow on, also past SO-9999", async () => {
    await withDb(shared, (db) =>
      db.query("INSERT INTO orders (org_id, order_no, customer_id, order_date) SELECT org_id, 'SO-9998', customer_id, '2026-01-01' FROM customers WHERE org_id = $1 LIMIT 1", [org]),
    );
    const importId = await newImport(org, admin, 3);
    await deliver([message(org, admin, importId, [row(2), row(3), row(4)])]);
    expect((await resultOf(importId)).orders.map((o) => o.order_no)).toEqual(["SO-9999", "SO-10000", "SO-10001"]);
  });

  it("go to a dedicated company's own database, and not to the shared one", async () => {
    const importId = await newImport(bigOrg, bigAdmin, 1, dedicated);
    expect(await deliver([message(bigOrg, bigAdmin, importId, [row(2)])])).toMatchObject({ acked: ["m1"] });
    expect(rowsOf((await resultOf(importId, dedicated)).orders)).toEqual([2]);
    const inShared = await withDb(shared, (db) => db.query("SELECT 1 FROM orders WHERE org_id = $1", [bigOrg]));
    expect(inShared.rowCount).toBe(0);
  });
});

describe("retry or acknowledge", () => {
  it("retries only the message that failed, not the others in its batch", async () => {
    // A company whose own database isn't connected: may be fixed, so retried.
    const lost = await addCompany();
    const lostAdmin = await addUser(lost);
    await withDb(shared, (db) => db.query("INSERT INTO tenants (org_id, tier, db_binding) VALUES ($1, 'dedicated', 'HYPERDRIVE_NOT_CONFIGURED')", [lost]));
    const importId = await newImport(org, admin, 2);
    const result = await deliver([
      message(org, admin, importId, [row(2)]),
      message(lost, lostAdmin, crypto.randomUUID(), [row(2)]),
      message(org, admin, importId, [row(3)]),
    ]);
    expect(result).toEqual({ acked: ["m1", "m3"], retried: [{ msgId: "m2", delaySeconds: 30 }], retryBatch: false });
    expect(rowsOf((await resultOf(importId)).orders)).toEqual([2, 3]);
  });

  it("retries later and later while Neon is down, and succeeds once it's back", async () => {
    const down = Object.create(env, { HYPERDRIVE: { value: { connectionString: "postgres://nobody:none@127.0.0.1:1/none" } } }) as Env;
    const importId = await newImport(org, admin, 1);
    const body = message(org, admin, importId, [row(2)]);
    const delays = [];
    for (const attempts of [1, 2, 3]) delays.push((await deliver([body], { withEnv: down, attempts })).retried[0]?.delaySeconds);
    expect(delays).toEqual([30, 60, 120]);
    // The dead-letter consumer waits longer, but never more than an hour.
    expect((await deliver([body], { withEnv: down, queue: DLQ, attempts: 1 })).retried[0]?.delaySeconds).toBe(60);
    expect((await deliver([body], { withEnv: down, queue: DLQ, attempts: 10 })).retried[0]?.delaySeconds).toBe(3600);

    expect(await deliver([body], { attempts: 4 })).toMatchObject({ acked: ["m1"], retried: [] });
    expect(rowsOf((await resultOf(importId)).orders)).toEqual([2]);
  });

  it("saves nothing of a message whose role check failed, and retries it", async () => {
    const noAuth = Object.create(env, { AUTH_DB: { value: { prepare: () => { throw new Error("simulated D1 outage"); } } } }) as Env;
    const importId = await newImport(org, admin, 1);
    expect((await deliver([message(org, admin, importId, [row(2)])], { withEnv: noAuth })).retried).toHaveLength(1);
    expect(await resultOf(importId)).toMatchObject({ orders: [], failed: [], status: "queued" });
  });

  it("acknowledges and logs a malformed message, without its content", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const body = { ...message(org, admin, crypto.randomUUID(), [row(2)]), v: 2, note: "Private Buyer" };
    for (const queue of [QUEUE, DLQ]) expect(await deliver([body, null], { queue })).toMatchObject({ acked: ["m1", "m2"], retried: [] });
    const lines = logged.mock.calls.map(([line]) => String(line)).filter((line) => line.includes("import_message_malformed"));
    expect(lines).toHaveLength(4);
    expect(lines.join()).not.toMatch(/Private Buyer|Ayesha/);
  });

  it("keeps the messages of a queue it doesn't know", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await deliver([{}], { queue: "some-other-queue" })).toMatchObject({ acked: [], retryBatch: true });
  });
});

describe("who may still import", () => {
  it.each([
    ["removed", "no longer a member", (userId: string) => env.AUTH_DB.prepare("DELETE FROM member WHERE userId = ?").bind(userId).run()],
    ["demoted", "no longer a company admin", (userId: string) => env.AUTH_DB.prepare("UPDATE member SET role = 'member' WHERE userId = ?").bind(userId).run()],
  ])("stops the import when its user is %s halfway, and keeps what was saved", async (_what, why, loseRight) => {
    const userId = await addUser(org);
    const importId = await newImport(org, userId, 3);
    await deliver([message(org, userId, importId, [row(2)])]);
    await loseRight(userId);
    expect(await deliver([message(org, userId, importId, [row(3)])])).toMatchObject({ acked: ["m1"], retried: [] });
    const refused = await resultOf(importId);
    expect(refused).toMatchObject({ status: "refused", failed: [] });
    expect(refused.refused_reason).toContain(why);
    expect(rowsOf(refused.orders)).toEqual([2]);

    // Being an admin again doesn't restart it, and the dead-letter consumer
    // leaves it alone.
    await env.AUTH_DB.prepare("DELETE FROM member WHERE userId = ?").bind(userId).run();
    await env.AUTH_DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'admin', ?)").bind(crypto.randomUUID(), org, userId, new Date().toISOString()).run();
    await deliver([message(org, userId, importId, [row(4)])]);
    await deliver([message(org, userId, importId, [row(4)])], { queue: DLQ });
    expect(await resultOf(importId)).toEqual(refused);
  });

  it("ignores a message for an import another admin of the company started", async () => {
    const other = await addUser(org);
    const importId = await newImport(org, admin, 1);
    for (const queue of [QUEUE, DLQ]) expect(await deliver([message(org, other, importId, [row(2)])], { queue })).toMatchObject({ acked: ["m1"] });
    expect(await resultOf(importId)).toMatchObject({ orders: [], failed: [], status: "queued" });
  });
});

describe("the dead-letter consumer", () => {
  it("fails only the rows that aren't done, and a late copy then adds nothing", async () => {
    const importId = await newImport(org, admin, 4);
    await deliver([message(org, admin, importId, [row(2), row(3, { quantity: "x" })])]);
    const all = message(org, admin, importId, [row(2), row(3, { quantity: "x" }), row(4), row(5)]);
    expect(await deliver([all], { queue: DLQ })).toMatchObject({ acked: ["m1"], retried: [] });

    const given = await resultOf(importId);
    expect(rowsOf(given.orders)).toEqual([2]);
    expect(given.failed).toEqual([
      { row: 3, reason: REASONS.quantity },
      { row: 4, reason: REASONS.notSaved },
      { row: 5, reason: REASONS.notSaved },
    ]);
    // Every row now has an answer, so the import is finished.
    expect(given.orders.length + given.failed.length).toBe(4);

    await deliver([all]);
    await deliver([all], { queue: DLQ });
    expect(await resultOf(importId)).toEqual(given);
  });
});
