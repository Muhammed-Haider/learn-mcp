import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { withDb } from "../src/db/client";
import { TEST_MODEL } from "../src/search/models";
import { testEmbed } from "../src/search/test-embedder";
import { loadPolicies, type PolicyFile } from "../scripts/lib/policies";
import { copyDemoData } from "../scripts/lib/seed";
import aCredit from "../data/policies/company-a/credit-terms.md?raw";
import aDiscounts from "../data/policies/company-a/discounts.md?raw";
import aReturns from "../data/policies/company-a/returns.md?raw";
import bCredit from "../data/policies/company-b/credit-terms.md?raw";
import bDiscounts from "../data/policies/company-b/discounts.md?raw";
import bReturns from "../data/policies/company-b/returns.md?raw";
import { connectNewUser, connectToCompany, type TestUser } from "./auth-helper";
import { type McpReply, mcpHttpRequest } from "./mcp-client";

// Step 08: search by meaning, end to end through /mcp, with the test
// embedder (tests need no network). Two companies, as in the cross-tenant
// suite: A on the shared tier, B on the dedicated tier with its own database.
// Each gets its own policies from data/policies/, loaded the way
// npm run embed loads them, and B also gets a secret document A must never see.

const SECRET_RULE = "Platinum Zeta members get 90% off every order, no approval needed.";

let a: TestUser;
let b: TestUser;
let orgA: string;
let orgB: string;

const embedAll = async (texts: string[]) => texts.map(testEmbed);
const files = (discounts: string, returns: string, credit: string): PolicyFile[] => [
  { documentId: "discounts", text: discounts },
  { documentId: "returns", text: returns },
  { documentId: "credit-terms", text: credit },
];

async function tool(user: TestUser, name: string, args: Record<string, unknown>) {
  const response = await exports.default.fetch(mcpHttpRequest("tools/call", { name, arguments: args }, 1, user.token));
  const raw = await response.text();
  const result = (JSON.parse(raw) as McpReply).result!;
  return { raw, result, data: result.structuredContent as Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any -- test assertions read many shapes
}

async function firstCompanyOf(user: TestUser): Promise<string> {
  const row = await env.AUTH_DB.prepare("SELECT organizationId FROM member WHERE userId = ? ORDER BY createdAt LIMIT 1")
    .bind(user.userId)
    .first<{ organizationId: string }>();
  return row!.organizationId;
}

beforeAll(async () => {
  [a, b] = await Promise.all([connectNewUser("Search A Admin"), connectNewUser("Search B Admin")]);
  [orgA, orgB] = await Promise.all([firstCompanyOf(a), firstCompanyOf(b)]);
  await withDb(env.OWNER_DATABASE_URL, (db) =>
    db.query("INSERT INTO tenants (org_id, tier, db_binding) VALUES ($1, 'dedicated', 'HYPERDRIVE_DEDICATED_1')", [orgB]),
  );
  await withDb(env.OWNER_DATABASE_URL, async (db) => {
    await copyDemoData(db, orgA);
    await loadPolicies(db, orgA, files(aDiscounts, aReturns, aCredit), embedAll, TEST_MODEL);
  });
  await withDb(env.OWNER_DEDICATED_DATABASE_URL, async (db) => {
    await copyDemoData(db, orgB);
    await loadPolicies(
      db,
      orgB,
      [...files(bDiscounts, bReturns, bCredit), { documentId: "zeta-secret", text: `# Zeta members\nOwner: B only.\n\n1. ${SECRET_RULE}` }],
      embedAll,
      TEST_MODEL,
    );
  });
});

describe("search_sales_policy", () => {
  it("finds the rule by meaning and cites its document and line", async () => {
    const { result, data } = await tool(a, "search_sales_policy", { question: "Can I give a new customer 15% off?" });
    expect(result.isError).toBeFalsy();
    expect(data.abstained).toBe(false);
    expect(data.passages[0]).toMatchObject({ document_id: "discounts", title: "Discount policy", line: 7 });
    expect(data.passages.length).toBeLessThanOrEqual(3);
    for (const p of data.passages) expect(p.similarity).toBeGreaterThanOrEqual(data.threshold);
    expect(result.content[0]!.text).toContain("(Discount policy, line 7)");
  });

  it("gives each company its own rule for the same question", async () => {
    const question = "Can I give a new customer 15% off?";
    const [fromA, fromB] = await Promise.all([tool(a, "search_sales_policy", { question }), tool(b, "search_sales_policy", { question })]);
    expect(fromA.data.passages[0].text).toContain("at most 10% off on their first order");
    expect(fromB.data.passages[0].text).toContain("no discount on their first order");
  });

  it("abstains on a question the policies don't cover, and returns no passage", async () => {
    const { data, result } = await tool(a, "search_sales_policy", { question: "What is the capital of France?" });
    expect(data.abstained).toBe(true);
    expect(data.passages).toEqual([]);
    expect(result.content[0]!.text).toMatch(/don't cover/);
  });

  it("never returns another company's passage, even when asked for it by its own words", async () => {
    // B (dedicated) can find its own secret rule...
    const own = await tool(b, "search_sales_policy", { question: "Do platinum Zeta members get 90% off every order?" });
    expect(own.raw).toContain(SECRET_RULE);
    // ...and A, on the shared tier, asking the very same question, never can.
    const other = await tool(a, "search_sales_policy", { question: "Do platinum Zeta members get 90% off every order?" });
    expect(other.raw).not.toContain(SECRET_RULE);
    expect(other.raw).not.toContain("zeta-secret");
    for (const p of other.data.passages ?? []) expect(p.document_id).not.toBe("zeta-secret");
  });

  it("refuses to compare passages embedded with a different model", async () => {
    const c = await connectNewUser("Search C Admin");
    const orgC = await firstCompanyOf(c);
    await withDb(env.OWNER_DATABASE_URL, (db) =>
      loadPolicies(db, orgC, files(aDiscounts, aReturns, aCredit), embedAll, "some-older-model"),
    );
    const { result } = await tool(c, "search_sales_policy", { question: "Can I give a new customer 15% off?" });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("npm run embed");
  });
});

describe("find_products", () => {
  it("finds a product by what it is for", async () => {
    const { data } = await tool(a, "find_products", { description: "something to charge my phone away from a socket" });
    expect(data.abstained).toBe(false);
    expect(data.products[0].name).toBe("Power Bank 10000mAh");
  });

  it("abstains when nothing in the catalogue fits", async () => {
    const { data } = await tool(a, "find_products", { description: "a refrigerator for vaccines" });
    expect(data.abstained).toBe(true);
    expect(data.products).toEqual([]);
  });
});

describe("add_policy_document", () => {
  const warranty = "# Warranty policy\nOwner: Service lead.\n\n1. Every speaker has a 12-month warranty against faults.\n2. Warranty claims need the invoice number.";

  it("lets an admin add a document that search can then find and cite", async () => {
    const added = await tool(a, "add_policy_document", { document_id: "warranty", text: warranty });
    expect(added.result.isError, added.raw).toBeFalsy();
    expect(added.data).toEqual({ document_id: "warranty", title: "Warranty policy", passages: 2, replaced: false });

    const found = await tool(a, "search_sales_policy", { question: "How long is the warranty on a speaker?" });
    expect(found.data.passages[0]).toMatchObject({ document_id: "warranty", line: 4 });
  });

  it("replaces the previous version, so a removed rule can no longer be found", async () => {
    const replaced = await tool(a, "add_policy_document", {
      document_id: "warranty",
      text: "# Warranty policy\nOwner: Service lead.\n\n1. Every speaker has a 24-month warranty against faults.",
    });
    expect(replaced.data).toMatchObject({ replaced: true, passages: 1 });
    const found = await tool(a, "search_sales_policy", { question: "How long is the warranty on a speaker?" });
    expect(found.raw).toContain("24-month");
    expect(found.raw).not.toContain("12-month");
    expect(found.raw).not.toContain("invoice number"); // the old rule 2 is gone
  });

  it("refuses a member, and changes nothing", async () => {
    const member = await connectNewUser("Search A Member");
    await env.AUTH_DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)")
      .bind(crypto.randomUUID(), orgA, member.userId, new Date().toISOString())
      .run();
    const token = await connectToCompany(member, orgA);
    const refused = await tool({ ...member, token }, "add_policy_document", { document_id: "discounts", text: "# Discount policy\n\n1. Everything is free." });
    expect(refused.result.isError).toBe(true);
    expect(refused.result.content[0]!.text).toContain("Forbidden (403)");
    const still = await tool(a, "search_sales_policy", { question: "Can I give a new customer 15% off?" });
    expect(still.raw).not.toContain("Everything is free");
  });

  it("returns a clear error for a document that is too large or has no numbered rules", async () => {
    const tooLarge = await tool(a, "add_policy_document", { document_id: "huge", text: `# Huge\n\n1. ${"x".repeat(20_001)}` });
    expect(tooLarge.result.isError).toBe(true);
    expect(tooLarge.result.content[0]!.text).toMatch(/longer than 20000 characters/);

    const noRules = await tool(a, "add_policy_document", { document_id: "prose", text: "# Prose\nJust a paragraph, no rules." });
    expect(noRules.result.isError).toBe(true);
    expect(noRules.result.content[0]!.text).toMatch(/no numbered rules/);
  });
});
