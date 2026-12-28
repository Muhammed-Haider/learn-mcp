import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { createExecutionContext, env } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { DatabaseUnavailableError, type Db } from "../src/db/client";
import { registerAnswerBusinessQuestion } from "../src/tools/answer-business-question";
import { registerCompareDesigns } from "../src/tools/compare-designs";
import { registerDescribeSchema } from "../src/tools/describe-schema";
import type { TenantContext } from "../src/tenant/context";
import { type McpReply, mcpHttpRequest } from "./mcp-client";

// A database that is always down, standing in for a Neon outage.
const brokenDb: Db = async () => {
  throw new DatabaseUnavailableError(new Error("simulated outage"));
};

// The same sales tools as the real server, wired to the broken database.
const ctx: TenantContext = { userId: "user1", orgId: "org1", role: "member", tier: "shared", requestId: "req1" };
const handler = createMcpHandler(() => {
  const server = new McpServer({ name: "broken-db-test", version: "1.0.0" });
  registerDescribeSchema(server, brokenDb, ctx);
  registerAnswerBusinessQuestion(server, brokenDb, ctx);
  registerCompareDesigns(server, brokenDb, ctx);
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

describe("the failure log line", () => {
  it("names the company, request and tool, and carries no raw error object", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await call("describe_schema", {});
      const line = spy.mock.calls.map((c) => String(c[0])).find((l) => l.includes("tool_failed"));
      expect(line).toBeDefined();
      expect(spy.mock.calls.every((c) => c.length === 1)).toBe(true);
      expect(JSON.parse(line!)).toMatchObject({ event: "tool_failed", org_id: "org1", request_id: "req1", tool: "describe_schema" });
    } finally {
      spy.mockRestore();
    }
  });
});
