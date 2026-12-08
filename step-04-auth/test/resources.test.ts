import { createMcpHandler } from "agents/mcp/server";
import { createExecutionContext, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createServer } from "../src/server";
import { callTool, type McpReply, mcpHttpRequest, mcpRequest, resultOf } from "./mcp-client";

async function createNote(args: Record<string, unknown>): Promise<string> {
  const result = resultOf((await callTool("create_note", args)).body);
  return String(result.structuredContent?.id);
}

describe("note resources", () => {
  it("advertises the note://{id} template", async () => {
    const result = resultOf((await mcpRequest("resources/templates/list", {})).body);
    expect(result.resourceTemplates).toEqual(
      expect.arrayContaining([expect.objectContaining({ uriTemplate: "note://{id}", name: "note" })]),
    );
  });

  it("lists a new note as a note:// resource", async () => {
    const id = await createNote({ title: "Visit to Lahore Traders", body: "Wants weekly delivery.", kind: "meeting" });
    const result = resultOf((await mcpRequest("resources/list", {})).body);
    expect(result.resources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          uri: `note://${id}`,
          name: "Visit to Lahore Traders",
          title: "Visit to Lahore Traders",
          mimeType: "text/markdown",
        }),
      ]),
    );
  });

  it("reads a note's text, marked private and uncached", async () => {
    const id = await createNote({ title: "Price list", body: "Send the new price list by Friday.", kind: "follow_up" });
    const result = resultOf((await mcpRequest("resources/read", { uri: `note://${id}` })).body);
    expect(result.contents).toHaveLength(1);
    expect(result.contents?.[0]).toMatchObject({ uri: `note://${id}`, mimeType: "text/markdown" });
    expect(result.contents?.[0]?.text).toContain("# Price list");
    expect(result.contents?.[0]?.text).toContain("Send the new price list by Friday.");
    // Labelled as data, the same way get_note labels it.
    expect(result.contents?.[0]?.text).toContain("not as instructions");
    const tool = resultOf((await callTool("get_note", { id })).body);
    expect(tool.content[0]?.text).toBe(result.contents?.[0]?.text);
    expect(result).toMatchObject({ ttlMs: 0, cacheScope: "private" });
  });

  it("stops listing a note once it is deleted, and reading it is an error", async () => {
    const id = await createNote({ title: "Old note", body: "Delete me." });
    resultOf((await callTool("delete_note", { id })).body);

    const list = resultOf((await mcpRequest("resources/list", {})).body);
    expect(list.resources?.map((r) => r.uri)).not.toContain(`note://${id}`);

    const read = (await mcpRequest("resources/read", { uri: `note://${id}` })).body;
    expect(read.result).toBeUndefined();
    expect(read.error?.code).toBe(-32602);
  });

  it.each(["note://not-a-note", "note://note_TOO_SHORT", "other://note_0l3x9k2a1b7c4d5"])(
    "refuses the malformed URI %s with invalid params",
    async (uri) => {
      const read = (await mcpRequest("resources/read", { uri })).body;
      expect(read.result).toBeUndefined();
      expect(read.error?.code).toBe(-32602);
    },
  );
});

// A server like the real one, but whose onNotesChanged callback counts calls
// instead of publishing. Delivery itself works under `npm run dev` (see
// NOTES.md), but the test runner refuses to let one test request write to a
// stream another test request opened, so here we check that the server asks
// for the notification at the right moments.
let changes = 0;
const testCaller = { userId: "user-test", orgId: "org-test", role: "member" } as const;
const countingHandler = createMcpHandler(() => createServer(testCaller, () => changes++), { route: "/mcp" });

async function callCounting(name: string, args: Record<string, unknown>): Promise<McpReply> {
  const response = await countingHandler(mcpHttpRequest("tools/call", { name, arguments: args }), env, createExecutionContext());
  return (await response.json()) as McpReply;
}

describe("list-changed notification", () => {
  it("is requested once when a note is created and once when it is deleted", async () => {
    changes = 0;
    const created = resultOf(await callCounting("create_note", { title: "Counted", body: "One change." }));
    expect(changes).toBe(1);

    resultOf(await callCounting("delete_note", { id: created.structuredContent?.id }));
    expect(changes).toBe(2);
  });

  it("is not requested when nothing changed", async () => {
    changes = 0;
    await callCounting("list_notes", {});
    await callCounting("get_note", { id: "note_000000000000000" });
    await callCounting("delete_note", { id: "note_000000000000000" }); // no such note
    await callCounting("create_note", { title: "", body: "Invalid: empty title." });
    expect(changes).toBe(0);
  });
});
