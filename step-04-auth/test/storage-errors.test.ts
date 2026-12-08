import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { createExecutionContext, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { registerNoteResources } from "../src/resources/notes";
import { registerCreateNote } from "../src/tools/create-note";
import { registerDeleteNote } from "../src/tools/delete-note";
import { registerGetNote } from "../src/tools/get-note";
import { registerListNotes } from "../src/tools/list-notes";
import { type McpReply, mcpHttpRequest } from "./mcp-client";

// A KV namespace whose every call fails, standing in for a KV outage. The
// local KV never fails, so this is the only way to test those error paths.
const brokenKv = new Proxy({} as KVNamespace, {
  get: () => async () => {
    throw new Error("simulated KV outage");
  },
});

// The same tools as the real server, wired to the broken KV.
const owner = { orgId: "org1", userId: "user1" };
// Counts list-changed requests: a failed write must not announce a change.
let changes = 0;
const handler = createMcpHandler(() => {
  const server = new McpServer({ name: "broken-kv-test", version: "1.0.0" });
  registerListNotes(server, brokenKv, owner);
  registerGetNote(server, brokenKv, owner);
  registerCreateNote(server, brokenKv, owner, () => changes++);
  registerDeleteNote(server, brokenKv, owner, () => changes++);
  registerNoteResources(server, brokenKv, owner);
  return server;
});

async function callBroken(name: string, args: Record<string, unknown>): Promise<McpReply> {
  const request = new Request("https://example.com/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": "tools/call",
      "mcp-name": name,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name,
        arguments: args,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  const response = await handler(request, env, createExecutionContext());
  return (await response.json()) as McpReply;
}

describe("when Workers KV fails", () => {
  it.each([
    ["list_notes", {}, "Try the same call again"],
    ["get_note", { id: "note_000000000000000" }, "Try the same call again"],
    ["delete_note", { id: "note_000000000000000" }, "Try the same call again"],
    // create_note isn't idempotent, so it must not suggest a blind retry.
    ["create_note", { title: "t", body: "x" }, "call list_notes to check before creating it again"],
  ])("%s returns a recoverable error, not a crash", async (tool, args, hint) => {
    changes = 0;
    const reply = await callBroken(tool, args);
    // Nothing was saved or deleted, so no list-changed notification.
    expect(changes).toBe(0);
    expect(reply.result?.isError).toBe(true);
    expect(reply.result?.content[0]?.text).toContain("The notes store didn't respond");
    expect(reply.result?.content[0]?.text).toContain(hint);
    // The raw error stays in the logs, out of the model's context.
    expect(reply.result?.content[0]?.text).not.toContain("simulated KV outage");
  });

  it("list_notes with a cursor suggests starting over without it", async () => {
    const reply = await callBroken("list_notes", { cursor: "stale" });
    expect(reply.result?.content[0]?.text).toContain("without a cursor");
  });

  it.each([
    ["resources/list", {}],
    ["resources/read", { uri: "note://note_000000000000000" }],
  ])("%s returns a short internal error, not the raw one", async (method, params) => {
    const response = await handler(mcpHttpRequest(method, params), env, createExecutionContext());
    const reply = (await response.json()) as McpReply;
    expect(reply.error?.code).toBe(-32603);
    expect(reply.error?.message).toContain("The notes store didn't respond");
    expect(reply.error?.message).not.toContain("simulated KV outage");
  });
});
