import { env } from "cloudflare:workers";
import { McpServer } from "@modelcontextprotocol/server";
import { forTenant } from "./db/client";
import type { ResolvedTenant } from "./tenant/resolve";
import { registerAddPolicyDocument } from "./tools/add-policy-document";
import { registerAnswerBusinessQuestion } from "./tools/answer-business-question";
import { createAuth } from "./auth/config";
import { registerApproveReport } from "./tools/approve-report";
import { registerBulkImportOrders } from "./tools/bulk-import-orders";
import { registerCompanySettings } from "./tools/company-settings";
import { registerCompareDesigns } from "./tools/compare-designs";
import { registerCreateOrder } from "./tools/create-order";
import { userStateFor } from "./state/for-user";
import { registerDescribeSchema } from "./tools/describe-schema";
import { registerDraftTools } from "./tools/draft";
import { registerFindProducts } from "./tools/find-products";
import { registerGetImportStatus } from "./tools/get-import-status";
import { registerGetReportStatus } from "./tools/get-report-status";
import { registerGenerateSalesReport } from "./tools/generate-sales-report";
import { registerGetSalesSummary } from "./tools/get-sales-summary";
import { registerListCompanyMembers } from "./tools/list-company-members";
import { registerListMyCompanies } from "./tools/list-my-companies";
import { registerListOrders } from "./tools/list-orders";
import { registerMemberTools } from "./tools/members";
import { registerSearchSalesPolicy } from "./tools/search-sales-policy";
import { registerStartOrder } from "./tools/start-order";
import { registerStartSalesReport } from "./tools/start-sales-report";
import { reportTasks } from "./tasks/report-tasks";
import { embed } from "./search/embed";
import { writeLimiter } from "./tools/write-limit";
import { registerWidgets } from "./widgets/resources";
import { SkillsExtension } from "@modelcontextprotocol/server/ext/skills";
import { createSkillSource } from "./skills/source";
import { registerUpdateCompanyPlaybook } from "./tools/update-company-playbook";

// The factory createMcpHandler calls on every request. It must build a NEW
// server each time: an McpServer can be connected to only one transport at a
// time, so a shared instance makes overlapping requests fail (or worse, keeps
// one request's state around for the next).
//
// Bindings come from `env` imported from cloudflare:workers, because the
// handler is created once at module level and calls this without an env.
//
// `ctx` is the tenant context for this request: company, user, role and
// tier (see src/tenant/). It comes from the access token and the membership
// table, never from tool arguments. `connectionString` reaches the company's
// own data: the shared database, or its dedicated one (src/db/tenants.ts).
// Only this file sees it, so no tool knows, or can choose, which it is.
//
// The sales tools get `db`, which runs each call in one transaction for the
// caller's company (src/db/client.ts). Either database is reached through
// Hyperdrive, logged in as the connector role, so the Worker holds no
// database password of its own and can't change the schema.
export function createServer({ ctx, connectionString }: ResolvedTenant): McpServer {
  const db = forTenant(connectionString, ctx.orgId);
  // Sales reports as MCP tasks (step 14). The server declares the extension
  // and answers tasks/get, tasks/update and tasks/cancel for this caller only.
  const tasks = reportTasks(db, env.SALES_REPORTS, ctx);
  const server = new McpServer({ name: "learn-mcp-step-14", version: "1.0.0" }, { extensions: [tasks] });
  // The signed-in user's own Durable Object (step 11): their draft order and
  // their count of recent writes. Tools get a way to open the caller's object,
  // never the binding, so no tool can open anyone else's. A fresh stub per
  // call, because one that failed stays broken.
  const userState = () => userStateFor(ctx);
  // Every tool that changes something gets this and checks it first.
  const limitWrite = writeLimiter(userState, ctx);
  registerDescribeSchema(server, db, ctx);
  registerAnswerBusinessQuestion(server, db, ctx);
  registerCompareDesigns(server, db, ctx);
  registerListOrders(server, db, ctx);
  registerGetSalesSummary(server, db, ctx);
  registerCreateOrder(server, db, ctx, limitWrite);
  // Opens the order form widget (step 09); the form itself calls create_order.
  registerStartOrder(server, db, ctx);
  // The draft order (step 11), kept in the user's own Durable Object.
  registerDraftTools(server, db, userState, ctx, limitWrite);
  // Bulk imports (step 12): the tool puts rows on the queue, and this Worker's
  // queue consumer saves them later.
  registerBulkImportOrders(server, db, env.ORDER_IMPORTS, ctx, limitWrite);
  registerGetImportStatus(server, db, ctx);
  // The yearly sales report (step 13): one tool starts a Workflow run, one
  // reads how far it is, and one sends it an admin's approval. All go to the caller's own company in Neon
  // first; the Workflow binding is only ever used with an id found there.
  // generate_sales_report (step 14) starts the same run, but as a task for a
  // client that knows Tasks. The step 13 tools stay for every other client.
  registerGenerateSalesReport(server, db, env.SALES_REPORTS, tasks, ctx, limitWrite);
  registerStartSalesReport(server, db, env.SALES_REPORTS, ctx, limitWrite);
  registerGetReportStatus(server, db, env.SALES_REPORTS, ctx);
  registerApproveReport(server, db, env.SALES_REPORTS, ctx, limitWrite);
  // Search by meaning (step 08): the question is embedded in the Worker
  // (Workers AI, or the test embedder in tests), then searched inside the
  // same company transaction as every other tool.
  const embedTexts = (texts: string[]) => embed(env, texts);
  registerSearchSalesPolicy(server, db, ctx, embedTexts);
  registerFindProducts(server, db, ctx, embedTexts);
  registerAddPolicyDocument(server, db, ctx, embedTexts, limitWrite);
  registerListCompanyMembers(server, env.AUTH_DB, ctx);
  // Company tools: settings live with the company's data (so `db`), cached in
  // KV; memberships live in D1, written through Better Auth's adapter.
  registerCompanySettings(server, db, env.SETTINGS_CACHE, ctx, limitWrite);
  // The data behind the company-playbook skill (step 10), admins only.
  registerUpdateCompanyPlaybook(server, db, env.SETTINGS_CACHE, ctx, limitWrite);
  registerListMyCompanies(server, env.AUTH_DB, ctx);
  // Better Auth is built only when a member tool actually runs: building it
  // starts database work, which must not be left pending on requests that
  // never use it.
  registerMemberTools(server, () => createAuth(env), env.AUTH_DB, env.BETTER_AUTH_URL, ctx, limitWrite);
  // MCP Apps widgets (step 09): the ui:// resources the sales tools will show.
  // The same files for every company; data arrives only in tool results.
  registerWidgets(server);
  // Skills over MCP (step 10): the SDK answers skills/list and skills/get,
  // serves the files through resources/read, publishes digests and declares
  // the extension. Our source decides which skills this caller sees. The cache
  // hint covers every skill result: private, because the list depends on the
  // caller's company, so no shared cache may hand it to anyone else; ttl 0, so
  // a changed playbook shows up on the next call.
  new SkillsExtension({
    source: createSkillSource(ctx, db, env.SETTINGS_CACHE),
    cacheHint: { ttlMs: 0, cacheScope: "private" },
  }).attach(server);
  return server;
}
