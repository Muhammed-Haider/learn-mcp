import { env } from "cloudflare:workers";
import { McpServer } from "@modelcontextprotocol/server";
import { forTenant } from "./db/client";
import type { ResolvedTenant } from "./tenant/resolve";
import { registerAddPolicyDocument } from "./tools/add-policy-document";
import { registerAnswerBusinessQuestion } from "./tools/answer-business-question";
import { createAuth } from "./auth/config";
import { registerCompanySettings } from "./tools/company-settings";
import { registerCompareDesigns } from "./tools/compare-designs";
import { registerCreateOrder } from "./tools/create-order";
import { registerDescribeSchema } from "./tools/describe-schema";
import { registerFindProducts } from "./tools/find-products";
import { registerGetSalesSummary } from "./tools/get-sales-summary";
import { registerListCompanyMembers } from "./tools/list-company-members";
import { registerListMyCompanies } from "./tools/list-my-companies";
import { registerListOrders } from "./tools/list-orders";
import { registerMemberTools } from "./tools/members";
import { registerSearchSalesPolicy } from "./tools/search-sales-policy";
import { registerStartOrder } from "./tools/start-order";
import { embed } from "./search/embed";
import { registerWidgets } from "./widgets/resources";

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
  const server = new McpServer({ name: "learn-mcp-step-10", version: "1.0.0" });
  const db = forTenant(connectionString, ctx.orgId);
  registerDescribeSchema(server, db, ctx);
  registerAnswerBusinessQuestion(server, db, ctx);
  registerCompareDesigns(server, db, ctx);
  registerListOrders(server, db, ctx);
  registerGetSalesSummary(server, db, ctx);
  registerCreateOrder(server, db, ctx);
  // Opens the order form widget (step 09); the form itself calls create_order.
  registerStartOrder(server, db, ctx);
  // Search by meaning (step 08): the question is embedded in the Worker
  // (Workers AI, or the test embedder in tests), then searched inside the
  // same company transaction as every other tool.
  const embedTexts = (texts: string[]) => embed(env, texts);
  registerSearchSalesPolicy(server, db, ctx, embedTexts);
  registerFindProducts(server, db, ctx, embedTexts);
  registerAddPolicyDocument(server, db, ctx, embedTexts);
  registerListCompanyMembers(server, env.AUTH_DB, ctx);
  // Company tools: settings live with the company's data (so `db`), cached in
  // KV; memberships live in D1, written through Better Auth's adapter.
  registerCompanySettings(server, db, env.SETTINGS_CACHE, ctx);
  registerListMyCompanies(server, env.AUTH_DB, ctx);
  // Better Auth is built only when a member tool actually runs: building it
  // starts database work, which must not be left pending on requests that
  // never use it.
  registerMemberTools(server, () => createAuth(env), env.AUTH_DB, env.BETTER_AUTH_URL, ctx);
  // MCP Apps widgets (step 09): the ui:// resources the sales tools will show.
  // The same files for every company; data arrives only in tool results.
  registerWidgets(server);
  return server;
}
