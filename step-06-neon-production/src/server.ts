import { env } from "cloudflare:workers";
import { McpServer } from "@modelcontextprotocol/server";
import type { Caller } from "./auth/caller";
import { forTenant } from "./db/client";
import { registerAnswerBusinessQuestion } from "./tools/answer-business-question";
import { registerCompareDesigns } from "./tools/compare-designs";
import { registerCreateOrder } from "./tools/create-order";
import { registerDescribeSchema } from "./tools/describe-schema";
import { registerGetSalesSummary } from "./tools/get-sales-summary";
import { registerListCompanyMembers } from "./tools/list-company-members";
import { registerListOrders } from "./tools/list-orders";

// The factory createMcpHandler calls on every request. It must build a NEW
// server each time: an McpServer can be connected to only one transport at a
// time, so a shared instance makes overlapping requests fail (or worse, keeps
// one request's state around for the next).
//
// Bindings come from `env` imported from cloudflare:workers, because the
// handler is created once at module level and calls this without an env.
//
// `caller` is the verified user, company and role for this request (see
// src/auth/caller.ts). It comes from the access token and the membership
// table, never from tool arguments.
//
// The sales tools get `db`, which runs each call in one transaction for the
// caller's company (src/db/client.ts). The connection goes through
// Hyperdrive, logged in as the connector role, so the Worker holds no
// database password of its own and can't change the schema.
export function createServer(caller: Caller): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-06", version: "1.0.0" });
  const db = forTenant(env.HYPERDRIVE.connectionString, caller.orgId);
  registerDescribeSchema(server, db, caller);
  registerAnswerBusinessQuestion(server, db, caller);
  registerCompareDesigns(server, db, caller);
  registerListOrders(server, db, caller);
  registerGetSalesSummary(server, db, caller);
  registerCreateOrder(server, db, caller);
  registerListCompanyMembers(server, env.AUTH_DB, caller);
  return server;
}
