import { env } from "cloudflare:workers";
import { McpServer } from "@modelcontextprotocol/server";
import type { Caller } from "./auth/caller";
import { readOnlyDb } from "./db/client";
import { registerAnswerBusinessQuestion } from "./tools/answer-business-question";
import { registerCompareDesigns } from "./tools/compare-designs";
import { registerDescribeSchema } from "./tools/describe-schema";
import { registerListCompanyMembers } from "./tools/list-company-members";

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
// Step 05 replaces the KV notes with sales data in Neon. The sales tools get
// `db`, which opens a connection per call (src/db/client.ts); they never see
// the connection string. All three are read-only, run only fixed SQL, and
// get a runner whose transactions Postgres itself keeps read-only.
export function createServer(caller: Caller): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-05", version: "1.0.0" });
  const db = readOnlyDb(env.DATABASE_URL);
  registerDescribeSchema(server, db, caller);
  registerAnswerBusinessQuestion(server, db, caller);
  registerCompareDesigns(server, db, caller);
  registerListCompanyMembers(server, env.AUTH_DB, caller);
  return server;
}
