import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { createExecutionContext, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { DatabaseUnavailableError, type Db } from "../src/db/client";
import { registerAnswerBusinessQuestion } from "../src/tools/answer-business-question";
import { registerCompareDesigns } from "../src/tools/compare-designs";
import { registerDescribeSchema } from "../src/tools/describe-schema";
import { type McpReply, mcpHttpRequest } from "./mcp-client";

// A database that is always down, standing in for a Neon outage.
const brokenDb: Db = async () => {
  throw new DatabaseUnavailableError(new Error("simulated outage"));
};

// The same sales tools as the real server, wired to the broken database.
const caller = { userId: "user1", orgId: "org1", role: "member" as const };
const handler = createMcpHandler(() => {
  const server = new McpServer({ name: "broken-db-test", version: "1.0.0" });
  registerDescribeSchema(server, brokenDb, caller);
  registerAnswerBusinessQuestion(server, brokenDb, caller);
  registerCompareDesigns(server, brokenDb, caller);
  return server;
});

async function call(name: string, args: Record<string, unknown>): Promise<McpReply> {
  const response = await handler(mcpHttpRequest("tools/call", { name, arguments: args }), env, createExecutionContext());
  return (await response.json()) as McpReply;
}

describe("when Neon is down", () => {
  it.each([
    ["describe_schema", {}],
    ["answer_business_question", { question: "sales_summary" }],
    ["compare_designs", { comparison: "customer_cities" }],
  ])("%s returns a recoverable error, not a crash or a raw database message", async (name, args) => {
    const reply = await call(name, args);
    expect(reply.result?.isError).toBe(true);
    const text = reply.result?.content[0]?.text ?? "";
    expect(text).toContain("The sales database didn't respond");
    expect(text).toContain("Try the same call again");
    expect(text).not.toContain("simulated outage");
  });
});
