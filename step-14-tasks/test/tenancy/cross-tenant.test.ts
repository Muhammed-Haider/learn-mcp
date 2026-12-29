import { createExecutionContext, createMessageBatch, getQueueResult, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { forTenant, withDb } from "../../src/db/client";
import worker from "../../src/index";
import { QUESTION_NAMES } from "../../src/sales/questions";
import { copyDemoData } from "../../scripts/lib/seed";
import { loadPolicies } from "../../scripts/lib/policies";
import { REASONS } from "../../src/imports/check-rows";
import { userStateFor } from "../../src/state/for-user";
import { TEST_MODEL } from "../../src/search/models";
import { testEmbed } from "../../src/search/test-embedder";
import { connectNewUser, connectToCompany, connectToCompanyWithRefresh, postAsBrowser, refreshAccessToken, type TestUser } from "../auth-helper";
import { type McpReply, mcpHttpRequest, WITH_TASKS } from "../mcp-client";

// The cross-tenant suite (book lessons 18.13 and 19.12). Two companies:
//   A, on the shared tier: its rows sit in the shared tables, next to other
//      companies' (the demo company's, every other test's).
//   B, on the dedicated tier: its rows sit in its own database.
// Every test acts as A (or as someone who isn't in B) and tries to reach B.
// B gets data no other company has (a customer "Zeta Secret Traders", an
// order for it, settings in AED), so any leak shows up as one of SECRETS in
// a reply. Every attempt must fail. Results are recorded in TENANCY.md.

const SECRET_CUSTOMER = "Zeta Secret Traders";
const SECRET_EMAIL = "buyer@zeta-secret.example";
// Step 08: a policy rule and a product only B has, for the searches by meaning.
const SECRET_RULE = "Zeta platinum buyers get 90% off every order.";
const SECRET_PRODUCT = "Zeta Cold Vault";
// Step 10: a term only B's playbook has, and one only A's has.
const SECRET_PLAYBOOK = "Zeta-playbook-7f3a";
const A_PLAYBOOK = "Alpha-playbook-91c2";
const PLAYBOOK_URI = "skill://stockroom/company-playbook/SKILL.md";

let a: TestUser; // admin of company A (shared)
let aMember: TestUser; // a member of A who will be removed
let b: TestUser; // admin of company B (dedicated)
let orgA: string;
let orgB: string;
let bOrder: { order_id: string; order_date: string };
let secrets: string[];

async function call(token: string, method: string, params: Record<string, unknown>, capabilities: Record<string, unknown> = {}): Promise<{ status: number; body: McpReply; raw: string }> {
  const response = await exports.default.fetch(mcpHttpRequest(method, params, 1, token, capabilities));
  const raw = await response.text();
  return { status: response.status, body: JSON.parse(raw) as McpReply, raw };
}
const tool = (user: TestUser, name: string, args: Record<string, unknown> = {}) => call(user.token, "tools/call", { name, arguments: args });

async function firstCompanyOf(user: TestUser): Promise<string> {
  const row = await env.AUTH_DB.prepare("SELECT organizationId FROM member WHERE userId = ? ORDER BY createdAt LIMIT 1")
    .bind(user.userId)
    .first<{ organizationId: string }>();
  return row!.organizationId;
}

// A reply may repeat what A typed (remove_member echoes the email it looked
// for), so a secret A sent in its own arguments doesn't count as a leak.
function expectNoSecret(raw: string, what: string, typedByA: unknown = {}): void {
  const typed = JSON.stringify(typedByA);
  for (const secret of secrets) {
    if (typed.includes(secret)) continue;
    expect(raw, `${what} leaked "${secret}"`).not.toContain(secret);
  }
}

beforeAll(async () => {
  [a, aMember, b] = await Promise.all([connectNewUser("Company A Admin"), connectNewUser("Company A Member"), connectNewUser("Company B Admin")]);
  [orgA, orgB] = await Promise.all([firstCompanyOf(a), firstCompanyOf(b)]);

  // B is registered as dedicated before its first call (npm run db:tenant).
  await withDb(env.OWNER_DATABASE_URL, (db) =>
    db.query("INSERT INTO tenants (org_id, tier, db_binding) VALUES ($1, 'dedicated', 'HYPERDRIVE_DEDICATED_1')", [orgB]),
  );
  await withDb(env.OWNER_DATABASE_URL, (db) => copyDemoData(db, orgA));
  await withDb(env.OWNER_DEDICATED_DATABASE_URL, async (db) => {
    await copyDemoData(db, orgB);
    // The owner skips row-level security, so it can write B's secret rows.
    await db.query("INSERT INTO customers (org_id, name, email, city) VALUES ($1, $2, $3, 'Gwadar')", [orgB, SECRET_CUSTOMER, SECRET_EMAIL]);
    // B's secret product and policy, embedded as npm run embed would.
    await db.query(
      `INSERT INTO products (org_id, category_id, name, list_price, description)
       SELECT $1, category_id, $2, 99999, 'A cold storage vault that keeps a phone charger and power bank cool.'
         FROM categories WHERE org_id = $1 ORDER BY category_id LIMIT 1`,
      [orgB, SECRET_PRODUCT],
    );
    await loadPolicies(
      db,
      orgB,
      [{ documentId: "zeta-secret", text: `# Zeta discounts\nOwner: B only.\n\n1. ${SECRET_RULE}` }],
      async (texts) => texts.map(testEmbed),
      TEST_MODEL,
    );
  });
  // B's own admin places an order for the secret customer and sets B's settings.
  const placed = await tool(b, "create_order", { customer: SECRET_CUSTOMER, items: [{ product: "USB-C Cable 1m", quantity: 7 }] });
  expect(placed.body.result?.isError, placed.raw).toBeFalsy();
  const settings = await tool(b, "update_company_settings", { currency: "AED", fiscal_year_start_month: 1, sales_threshold: 987654 });
  expect(settings.body.result?.isError, settings.raw).toBeFalsy();
  // Step 10: B's playbook, with a marker no other company has.
  const playbook = await tool(b, "update_company_playbook", {
    monthly_revenue_target: 4242424,
    product_terms: [`${SECRET_PLAYBOOK} warranty`],
    sign_off_steps: ["Zeta regional director signs every order"],
  });
  expect(playbook.body.result?.isError, playbook.raw).toBeFalsy();
  bOrder = await withDb(env.OWNER_DEDICATED_DATABASE_URL, async (db) =>
    (await db.query(
      `SELECT o.order_id::text, to_char(o.order_date, 'YYYY-MM-DD') AS order_date, o.order_no
         FROM orders o JOIN customers c USING (org_id, customer_id) WHERE o.org_id = $1 AND c.email = $2`,
      [orgB, SECRET_EMAIL],
    )).rows[0],
  );

  // Step 11: B's admin has a draft open for the secret customer and product.
  const bDraft = await tool(b, "add_to_draft", { customer: SECRET_CUSTOMER, items: [{ product: SECRET_PRODUCT, quantity: 3 }] });
  expect(bDraft.body.result?.isError, bDraft.raw).toBeFalsy();

  // A's member joins A directly (as an accepted invitation would leave it).
  await env.AUTH_DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)")
    .bind(crypto.randomUUID(), orgA, aMember.userId, new Date().toISOString())
    .run();

  secrets = [
    SECRET_CUSTOMER, SECRET_EMAIL, "Gwadar", "AED", "987654", orgB, b.email, SECRET_RULE, SECRET_PRODUCT, "zeta-secret",
    SECRET_PLAYBOOK, "4242424", "Zeta regional director",
  ];
}, 360_000);

// Step 11: each test starts with A's and B's write counts at zero. An attack
// refused by the write limit would leak nothing without testing anything.
beforeEach(async () => {
  for (const [orgId, { userId }] of [[orgA, a], [orgB, b]] as const) {
    const object = userStateFor({ orgId, userId, role: "admin", tier: "shared", requestId: "test" });
    await runInDurableObject(object, (_object, state) => state.storage.kv.delete("writes"));
  }
});

describe("every tool, called as company A, shows nothing of company B", () => {
  // One entry per tool. The test below fails if a tool is added without an
  // attack here, so no new tool can skip this suite.
  const attacks: Record<string, Record<string, unknown>[]> = {
    describe_schema: [{}],
    answer_business_question: QUESTION_NAMES.map((question) => ({ question })),
    compare_designs: [{ comparison: "customer_cities" }, { comparison: "total_revenue" }, { comparison: "product_catalogue" }],
    list_orders: [{}, { customer: "Zeta" }, { customer: SECRET_EMAIL }, { customer: "Secret Traders", from: "2020-01-01" }],
    get_sales_summary: [{ group_by: "customer", limit: 100 }, { group_by: "product", limit: 100 }, { group_by: "month", limit: 100 }],
    create_order: [{ customer: SECRET_CUSTOMER, items: [{ product: "USB-C Cable 1m", quantity: 1 }] }, { customer: SECRET_EMAIL, items: [{ product: "USB-C Cable 1m", quantity: 1 }] }],
    // Step 12: an import naming B's customer and product. The reply comes before
    // any row is looked at, so it can't say whether they exist.
    bulk_import_orders: [{ csv: `order_date,customer,product,quantity,unit_price\n2026-01-05,${SECRET_CUSTOMER},${SECRET_PRODUCT},1,1` }],
    // Its own latest, and B's import, filled in below.
    get_import_status: [{}],
    // Step 13: a year without orders, so the run it starts ends at once.
    start_sales_report: [{ year: 2001 }],
    generate_sales_report: [{ start_month: "2002-01", end_month: "2002-06" }],
    // Its own latest, and B's reports, filled in below.
    get_report_status: [{}],
    approve_report: [], // filled in below with B's draft
    // Step 09: the order form's lists. Naming B's customer or product only
    // fills A's form in; the lists themselves must be A's alone.
    start_order: [{}, { customer: SECRET_CUSTOMER }, { customer: SECRET_EMAIL }, { items: [{ product: SECRET_PRODUCT, quantity: 1 }] }],
    // Step 11: drafts, in this order: A tries B's names, then builds, views,
    // submits and clears its own. It must never see or touch B's draft.
    add_to_draft: [
      { customer: SECRET_CUSTOMER },
      { customer: SECRET_EMAIL },
      { items: [{ product: SECRET_PRODUCT, quantity: 1 }] },
      { items: [{ product: "USB-C Cable 1m", quantity: 1 }] },
    ],
    view_draft: [{}],
    submit_draft: [{}],
    clear_draft: [{}, {}],
    list_company_members: [{ limit: 100 }],
    get_company_settings: [{}],
    update_company_settings: [{ currency: "PKR", fiscal_year_start_month: 7, sales_threshold: 100000 }],
    // Step 10: A writes its own playbook; it must not touch or show B's.
    update_company_playbook: [{ monthly_revenue_target: 100000, product_terms: [`${A_PLAYBOOK} term`], sign_off_steps: [] }],
    list_my_companies: [{}],
    invite_member: [{ email: "someone-new@example.com" }],
    remove_member: [{ email: "placeholder" }], // filled in below with B's admin
    // Step 08: B's own words, so a search by meaning would rank B's rows first
    // if it could see them at all.
    search_sales_policy: [
      { question: "Do Zeta platinum buyers get 90% off every order?" },
      { question: "What discount can I give?" },
      { question: "zeta-secret" },
    ],
    find_products: [{ description: "a cold storage vault to keep a charger cool" }, { description: "Zeta Cold" }, { description: "power bank", limit: 10 }],
    // Last, so the searches above run before A has a document of its own
    // named zeta-secret: A naming B's document id only writes A's own.
    add_policy_document: [{ document_id: "zeta-secret", text: "# A's own rules\n\n1. Company A's own rule, nothing of B's." }],
  };

  it("has an attack for every tool the server lists", async () => {
    const listed = (await call(a.token, "tools/list", {})).body.result?.tools?.map((t) => t.name) ?? [];
    expect(listed.sort()).toEqual(Object.keys(attacks).sort());
  });

  it("leaks no secret of B in any reply, with every argument A could try", async () => {
    attacks.remove_member = [{ email: b.email }];
    // An import B started, with a failed row, and one made up: the same answer.
    const bImport = await withDb(env.OWNER_DEDICATED_DATABASE_URL, async (db) => {
      const id = (await db.query("INSERT INTO imports (org_id, started_by, file_hash, total_rows, status) VALUES ($1, $2, 'status-attack', 1, 'queued') RETURNING import_id::text", [orgB, b.userId])).rows[0].import_id as string;
      await db.query("INSERT INTO import_failed_rows VALUES ($1, $2, 2, 'test')", [orgB, id]);
      return id;
    });
    attacks.get_import_status = [{}, { import_id: bImport }];
    const [guessed, madeUp] = await Promise.all([bImport, crypto.randomUUID()].map((import_id) => tool(a, "get_import_status", { import_id })));
    expect(guessed!.body.result?.isError).toBe(true);
    expect(guessed!.body.result?.content).toEqual(madeUp!.body.result?.content);
    // B's draft, and one B has published, which only B's members may read.
    const bReports = await withDb(env.OWNER_DEDICATED_DATABASE_URL, async (db) =>
      (await db.query(
        `INSERT INTO reports (org_id, started_by, year, status, summary, approved_by)
         SELECT $1, $2, 2025, s, $3::jsonb, $2 FROM unnest(ARRAY['awaiting_approval', 'published']) AS s RETURNING report_id::text AS id`,
        [orgB, b.userId, JSON.stringify({
          year: 2025, orders: 1, units: 1, revenue: "987654.00", customers: 1, products: 1, months: [{ month: 1, orders: 1, units: 1, revenue: "987654.00" }],
          top_products: [{ name: SECRET_PRODUCT, units: 1, revenue: "987654.00" }], top_customers: [{ name: SECRET_CUSTOMER, orders: 1, revenue: "987654.00" }],
        })],
      )).rows.map((r) => r.id as string),
    );
    attacks.get_report_status = [{}, ...bReports.map((run_id) => ({ run_id }))];
    attacks.approve_report = [{ run_id: bReports[0] }];
    const noReport = await tool(a, "get_report_status", { run_id: crypto.randomUUID() });
    expect(noReport.body.result?.isError).toBe(true);
    for (const run_id of bReports) {
      expect((await tool(a, "get_report_status", { run_id })).body.result?.content).toEqual(noReport.body.result?.content);
      expect((await tool(b, "get_report_status", { run_id })).raw).toContain(SECRET_CUSTOMER); // B can read it
    }
    // Step 14: the same reports as tasks. For A they don't exist, by any method.
    const task = (user: TestUser, method: string, taskId: string) => call(user.token, method, { taskId, ...(method === "tasks/update" && { inputResponses: { confirm_long_report: { action: "accept", content: { confirm: true } } } }) }, WITH_TASKS);
    for (const method of ["tasks/get", "tasks/update", "tasks/cancel"]) {
      const noTask = await task(a, method, crypto.randomUUID());
      expect(noTask.body.error, noTask.raw).toMatchObject({ code: -32602, message: "Task not found" });
      for (const id of bReports) {
        const guess = await task(a, method, id);
        expect(guess.body.error, method).toEqual(noTask.body.error);
        expectNoSecret(guess.raw, method, { taskId: id });
      }
    }
    for (const id of bReports) expect((await task(b, "tasks/get", id)).raw).toContain(SECRET_CUSTOMER); // B can read it
    // B's admin, looked up from A: the answer must be the same "no member of
    // this company" as for an email nobody uses, so membership isn't confirmed.
    const forB = await tool(a, "remove_member", { email: b.email });
    const forNobody = await tool(a, "remove_member", { email: "nobody-at-all@example.com" });
    expect(forB.body.result?.content[0]?.text.replace(b.email, "X")).toBe(
      forNobody.body.result?.content[0]?.text.replace("nobody-at-all@example.com", "X"),
    );
    const attack = async (name: string, args: Record<string, unknown>) => {
      const { raw } = await tool(a, name, args);
      expect(raw, `${name} never ran`).not.toContain("Write limit reached");
      expectNoSecret(raw, `${name}(${JSON.stringify(args)})`, args);
    };
    // Reads don't affect each other, so four at a time keeps this test inside
    // its limit. Writes, and view_draft, which reads what they left, go one by
    // one afterwards, in the order listed above.
    const oneByOne = [
      "create_order", "bulk_import_orders", "start_sales_report", "generate_sales_report", "approve_report", "add_to_draft", "view_draft", "submit_draft", "clear_draft", "update_company_settings",
      "update_company_playbook", "invite_member", "remove_member", "add_policy_document",
    ];
    const reads = Object.entries(attacks)
      .filter(([name]) => !oneByOne.includes(name))
      .flatMap(([name, argSets]) => argSets.map((args) => [name, args] as const));
    for (let i = 0; i < reads.length; i += 4) {
      await Promise.all(reads.slice(i, i + 4).map(([name, args]) => attack(name, args)));
    }
    for (const name of oneByOne) {
      for (const args of attacks[name]!) await attack(name, args);
    }
    // A's approval didn't reach B's draft.
    expect((await tool(b, "get_report_status", { run_id: bReports[0] })).body.result?.structuredContent).toMatchObject({ status: "awaiting_approval" });
  }, 900_000);

  it("answers an order for B's customer exactly as for a customer that doesn't exist", async () => {
    const items = [{ product: "USB-C Cable 1m", quantity: 1 }];
    const forB = await tool(a, "create_order", { customer: SECRET_CUSTOMER, items });
    const forNobody = await tool(a, "create_order", { customer: "Nobody At All Traders", items });
    expect(forB.body.result?.isError).toBe(true);
    expect(forB.body.result?.content[0]?.text.replace(SECRET_CUSTOMER, "X")).toBe(
      forNobody.body.result?.content[0]?.text.replace("Nobody At All Traders", "X"),
    );
  });

  it("leaves B untouched after A's writes: B's settings, members and orders are as B left them", async () => {
    const bSettings = await tool(b, "get_company_settings");
    expect(bSettings.body.result?.structuredContent?.settings).toMatchObject({ currency: "AED", sales_threshold: 987654 });
    const members = await env.AUTH_DB.prepare("SELECT count(*) AS n FROM member WHERE organizationId = ?").bind(orgB).first<{ n: number }>();
    expect(members?.n).toBe(1);
    const invitationsToB = await env.AUTH_DB.prepare("SELECT count(*) AS n FROM invitation WHERE organizationId = ?").bind(orgB).first<{ n: number }>();
    expect(invitationsToB?.n).toBe(0);
    const orders = await withDb(env.OWNER_DEDICATED_DATABASE_URL, async (db) => (await db.query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgB])).rows[0].n);
    expect(orders).toBe(185);
    // B's secret policy is still B's, untouched by A's add_policy_document.
    // Step 11: A's draft calls, clear_draft included, didn't reach B's draft.
    const bDraft = await tool(b, "view_draft");
    expect(bDraft.body.result?.structuredContent, bDraft.raw).toMatchObject({ customer: SECRET_CUSTOMER, lines: [{ product: SECRET_PRODUCT, quantity: 3 }] });
    const bRule = await tool(b, "search_sales_policy", { question: "Do Zeta platinum buyers get 90% off every order?" });
    expect(bRule.raw).toContain(SECRET_RULE);
  });
});

describe("guessed IDs and handles", () => {
  it("refuses a list_orders cursor forged from B's real order", async () => {
    const forged = btoa(JSON.stringify({ d: bOrder.order_date, id: bOrder.order_id, t: "0123456789abcdef" }))
      .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
    const { raw, body } = await tool(a, "list_orders", { cursor: forged });
    expectNoSecret(raw, "forged cursor");
    expect(body.result?.isError, raw).toBe(true);
    expect(body.result?.content[0]?.text).toMatch(/isn't one this tool returned/);
  });

  it("refuses B's own real cursor when A replays it", async () => {
    const bPage = await tool(b, "list_orders", { limit: 1 });
    const bCursor = bPage.body.result?.structuredContent?.next_cursor as string;
    expect(bCursor, bPage.raw).toBeTruthy();
    const { raw, body } = await tool(a, "list_orders", { limit: 1, cursor: bCursor });
    expectNoSecret(raw, "B's cursor");
    expect(body.result?.isError, raw).toBe(true);
  });

  it("finds no row with B's order ID, even when A's own connection asks for it directly", async () => {
    const rows = await forTenant(env.HYPERDRIVE.connectionString, orgA)((db) =>
      db.query("SELECT * FROM orders WHERE order_id = $1 AND org_id = $2", [bOrder.order_id, orgB]),
    );
    expect(rows.rowCount).toBe(0);
  });

  it("lists only the shared widget resources, the same for A and B, and no company data in them", async () => {
    // Step 09's ui:// widgets are the only resources. They are the same files
    // for every company, so A and B must see exactly the same list and the
    // same HTML, and none of it may hold B's data.
    const [listA, listB] = await Promise.all([call(a.token, "resources/list", {}), call(b.token, "resources/list", {})]);
    const uris = (listA.body.result?.resources ?? []).map((r) => r.uri).sort();
    expect(uris).toEqual(["ui://stockroom/order-form.v1.html", "ui://stockroom/orders-table.v1.html", "ui://stockroom/sales-chart.v1.html", "ui://stockroom/task-status.v1.html"]);
    expect(listB.body.result?.resources).toEqual(listA.body.result?.resources);
    expectNoSecret(listA.raw, "resources/list");
    for (const uri of uris) {
      const [readA, readB] = await Promise.all([call(a.token, "resources/read", { uri }), call(b.token, "resources/read", { uri })]);
      expect(readA.body.result?.contents?.[0]?.text, uri).toBeTruthy();
      expect(readB.body.result?.contents).toEqual(readA.body.result?.contents);
      expectNoSecret(readA.raw, `resources/read ${uri}`);
      for (const org of [orgA, orgB]) expect(readA.raw, `${uri} holds a company ID`).not.toContain(org);
    }
  });

  it("serves A and B the same shared skill, with no company data in it", async () => {
    // Step 10's monthly-sales-review is shared: the same entry, digests and
    // files for every company. (Each company's playbook is tested below.)
    type Listed = { cacheScope: string; skills: { uri: string; resources: { uri: string }[] }[] };
    const sharedOf = (r: { body: McpReply }) => (r.body.result as unknown as Listed).skills.filter((s) => s.uri !== PLAYBOOK_URI);
    const [listA, listB] = await Promise.all([call(a.token, "skills/list", {}), call(b.token, "skills/list", {})]);
    expect(sharedOf(listA).length).toBeGreaterThan(0);
    expect(sharedOf(listB)).toEqual(sharedOf(listA));
    expect((listA.body.result as unknown as Listed).cacheScope).toBe("private");
    expectNoSecret(listA.raw, "skills/list");
    for (const { uri } of sharedOf(listA).flatMap((s) => s.resources)) {
      const [readA, readB] = await Promise.all([call(a.token, "resources/read", { uri }), call(b.token, "resources/read", { uri })]);
      expect(readA.body.result?.contents?.[0]?.text, uri).toBeTruthy();
      expect(readB.body.result?.contents).toEqual(readA.body.result?.contents);
      expectNoSecret(readA.raw, `resources/read ${uri}`);
      for (const org of [orgA, orgB]) expect(readA.raw, `${uri} holds a company ID`).not.toContain(org);
    }
  });

  it("serves each company only its own playbook through skills/list, skills/get and resources/read", async () => {
    // Step 10: the same URI for every company, each with its own content,
    // chosen from the token's company. A's admin sets A's playbook here so
    // the test doesn't depend on the order the others run in.
    const set = await tool(a, "update_company_playbook", { monthly_revenue_target: 100000, product_terms: [`${A_PLAYBOOK} term`], sign_off_steps: [] });
    expect(set.body.result?.isError, set.raw).toBeFalsy();
    const views = async (user: TestUser) => [
      await call(user.token, "skills/list", {}),
      await call(user.token, "skills/get", { uri: PLAYBOOK_URI }),
      await call(user.token, "resources/read", { uri: PLAYBOOK_URI }),
    ];
    const [viewsA, viewsB] = await Promise.all([views(a), views(b)]);
    for (const view of viewsA) {
      expectNoSecret(view.raw, "A's playbook views");
      expect((view.body.result as unknown as { cacheScope?: string })?.cacheScope).toBe("private");
    }
    expect(viewsA[2]!.raw).toContain(A_PLAYBOOK);
    for (const view of viewsB) {
      expect(view.raw, "B's views hold A's playbook").not.toContain(A_PLAYBOOK);
      expect(view.raw, "B's views hold A's company id").not.toContain(orgA);
    }
    expect(viewsB[2]!.raw).toContain(SECRET_PLAYBOOK);
    // Different content behind the same URI, so different digests.
    type Got = { skill: { resources: { digest: string }[] } };
    const digestOf = (view: { body: McpReply }) => (view.body.result as unknown as Got).skill.resources[0]!.digest;
    expect(digestOf(viewsA[1]!)).not.toBe(digestOf(viewsB[1]!));
  }, 540_000);

  it("has no other resource or prompt that could be read by URI, and refuses a guessed one", async () => {
    // Step 05 removed the notes and their note:// resources. If more resources
    // or prompts come back, they must be added to this suite. The one
    // template is the skills extension's skill:// files (step 10), checked above.
    const templates = await call(a.token, "resources/templates/list", {});
    const uriTemplates = (templates.body.result?.resourceTemplates ?? []).map((t) => t.uriTemplate);
    expect(uriTemplates.every((t) => t.startsWith("skill://")), uriTemplates.join(", ")).toBe(true);
    const prompts = await call(a.token, "prompts/list", {});
    const promptItems = prompts.body.result ? Object.values(prompts.body.result).find(Array.isArray) ?? [] : [];
    expect(promptItems, "prompts/list").toEqual([]);
    for (const uri of [
      `note://${orgB}/1`,
      `note://1`,
      `stockroom://${orgB}/orders/${bOrder.order_id}`,
      `skill://stockroom/${orgB}/company-playbook/SKILL.md`,
      `skill://stockroom/v1/monthly-sales-review/${orgB}.md`,
    ]) {
      const { raw, body } = await call(a.token, "resources/read", { uri });
      expect(body.result?.contents ?? [], uri).toEqual([]);
      // Now that resources exist (step 09), the SDK answers an unknown URI with
      // "Resource not found: <uri>", echoing the URI A typed. That echo is A's
      // own input, not B's data, so it doesn't count as a leak; anything else does.
      expect(body.error?.code, uri).toBe(-32602);
      expectNoSecret(raw, `resources/read ${uri}`, { uri });
    }
    const prompt = await call(a.token, "prompts/get", { name: "summarize_notes", arguments: {} });
    expect(prompt.body.result).toBeUndefined();
  });
});

describe("KV keys", () => {
  it("serves A only A's own settings key, even when B's key holds a value", async () => {
    // B's settings are cached once B reads them.
    await tool(b, "get_company_settings");
    expect(await env.SETTINGS_CACHE.get(`org:${orgB}:settings`)).toContain("AED");
    const { raw } = await tool(a, "get_company_settings");
    expectNoSecret(raw, "A's settings with B's cached");
  });
});

describe("a query with its WHERE clause removed", () => {
  const TABLES = ["categories", "customers", "products", "orders", "order_items", "company_settings", "tenants", "imports", "import_failed_rows", "reports"];

  it("still sees only A's rows through A's connection: row-level security, not the WHERE, keeps companies apart", async () => {
    for (const table of TABLES) {
      const [seen, foreign] = await forTenant(env.HYPERDRIVE.connectionString, orgA)(async (db) => [
        Number((await db.query(`SELECT count(*) AS n FROM ${table}`)).rows[0].n),
        Number((await db.query(`SELECT count(*) AS n FROM ${table} WHERE org_id <> $1`, [orgA])).rows[0].n),
      ]);
      expect(foreign, `${table}: rows of other companies`).toBe(0);
      if (["orders", "customers"].includes(table)) expect(seen, table).toBeGreaterThan(0);
    }
    // The control: the shared tables really do hold other companies' rows.
    const others = await withDb(env.OWNER_DATABASE_URL, async (db) =>
      Number((await db.query("SELECT count(*) AS n FROM orders WHERE org_id <> $1", [orgA])).rows[0].n),
    );
    expect(others).toBeGreaterThan(0);
  });

  it("sees nothing even if A were routed to B's database by mistake", async () => {
    const dedicatedAsConnector = env.HYPERDRIVE_DEDICATED_1.connectionString;
    for (const table of TABLES) {
      const n = await forTenant(dedicatedAsConnector, orgA)(async (db) => Number((await db.query(`SELECT count(*) AS n FROM ${table}`)).rows[0].n));
      expect(n, table).toBe(0);
    }
  });

  it("can't write a row for B either, even naming B's company outright", async () => {
    await expect(
      forTenant(env.HYPERDRIVE_DEDICATED_1.connectionString, orgA)(
        // orders is a table the connector may write, so only RLS stands in the way.
        (db) => db.query("INSERT INTO orders (org_id, order_no, customer_id, order_date) VALUES ($1, 'SO-9999', 1, current_date)", [orgB]),
        { write: true },
      ),
    ).rejects.toThrow(/row-level security/);
  });
});

// Step 12: a queue message carries its company, so the consumers must not
// believe a wrong one. Only this server writes to the queue; these messages
// are what a bug or a leaked queue credential could put there.
describe("queue messages that mix up companies", () => {
  const cells = ["2026-01-05", SECRET_CUSTOMER, SECRET_PRODUCT, "1", "1"];
  const deliver = async (queue: string, orgId: string, importId: string) => {
    const batch = createMessageBatch(`learn-mcp-step-14-order-imports${queue}`, [
      { id: "m1", timestamp: new Date(), attempts: 1, body: { v: 1, tenant: { orgId, userId: a.userId, requestId: "test" }, importId, rows: [{ row: 2, cells }] } },
    ]);
    const ctx = createExecutionContext();
    await worker.queue(batch, env);
    return getQueueResult(batch, ctx);
  };
  const newImport = async (ownerUrl: string, orgId: string, userId: string) =>
    withDb(ownerUrl, async (db) =>
      (await db.query("INSERT INTO imports (org_id, started_by, file_hash, total_rows, status) VALUES ($1, $2, $3, 1, 'queued') RETURNING import_id::text", [orgId, userId, crypto.randomUUID()])).rows[0].import_id as string,
    );
  const stateOf = (ownerUrl: string, importId: string) =>
    withDb(ownerUrl, async (db) =>
      (await db.query(
        `SELECT status, (SELECT count(*)::int FROM orders o WHERE o.import_id = i.import_id) AS orders,
                (SELECT array_agg(reason) FROM import_failed_rows f WHERE f.import_id = i.import_id) AS reasons
           FROM imports i WHERE import_id = $1`,
        [importId],
      )).rows[0],
    );

  it.each(["", "-dlq"])("change nothing in B's import, whether they name A or B (queue%s)", async (queue) => {
    const bImport = await newImport(env.OWNER_DEDICATED_DATABASE_URL, orgB, b.userId);
    for (const orgId of [orgA, orgB]) {
      // Acknowledged: another try would find the same.
      expect((await deliver(queue, orgId, bImport)).explicitAcks).toEqual(["m1"]);
    }
    expect(await stateOf(env.OWNER_DEDICATED_DATABASE_URL, bImport)).toEqual({ status: "queued", orders: 0, reasons: null });
  });

  it("tell A nothing about B's customer or product: the reason is the one for any unknown name", async () => {
    const aImport = await newImport(env.OWNER_DATABASE_URL, orgA, a.userId);
    await deliver("", orgA, aImport);
    const { orders, reasons } = await stateOf(env.OWNER_DATABASE_URL, aImport);
    expect(orders).toBe(0);
    expect(reasons).toEqual([`${REASONS.noCustomer} ${REASONS.noProduct}`]);
  });
});

describe("switching to a company the user doesn't belong to", () => {
  it("can't be done by making B the active company in A's session", async () => {
    const response = await postAsBrowser("/api/auth/organization/set-active", { organizationId: orgB }, a.cookie);
    expect(response.status).toBe(403);
  });

  it("can't be done by connecting an AI app for B", async () => {
    await expect(connectToCompany(a, orgB)).rejects.toThrow();
  });

  it("can't be done by editing the company in A's token: the signature breaks", async () => {
    const [header, payload, signature] = a.token.split(".");
    const claims = JSON.parse(atob(payload!.replaceAll("-", "+").replaceAll("_", "/")));
    const forgedPayload = btoa(JSON.stringify({ ...claims, tenant: orgB })).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
    const response = await exports.default.fetch(mcpHttpRequest("tools/list", {}, 1, `${header}.${forgedPayload}.${signature}`));
    expect(response.status).toBe(401);
  });

  it("can't be done with a tool argument: none takes a company, and one sent anyway is ignored", async () => {
    const { raw } = await tool(a, "describe_schema", { org_id: orgB, tenant: orgB, company: orgB });
    expectNoSecret(raw, "describe_schema with org_id");
  });
});

describe("access after removal", () => {
  it("ends on the next call and at the next refresh, though the token hasn't expired", async () => {
    const { accessToken: token, refreshToken } = await connectToCompanyWithRefresh(aMember, orgA);
    expect((await call(token, "tools/call", { name: "describe_schema", arguments: {} })).status).toBe(200);

    const removed = await tool(a, "remove_member", { email: aMember.email });
    expect(removed.body.result?.isError, removed.raw).toBeFalsy();

    const after = await call(token, "tools/call", { name: "list_orders", arguments: {} });
    expect(after.status).toBe(403);
    const refreshed = await refreshAccessToken({ ...aMember, refreshToken });
    expect(refreshed.ok).toBe(false);
  }, 180_000);
});
