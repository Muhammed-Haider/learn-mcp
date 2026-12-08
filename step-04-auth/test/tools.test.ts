import { describe, expect, it } from "vitest";
import { callTool, mcpRequest, resultOf } from "./mcp-client";

// Creates a note through the tool and returns its ID.
async function createNote(args: Record<string, unknown>): Promise<string> {
  const result = resultOf((await callTool("create_note", args)).body);
  return String(result.structuredContent?.id);
}

// True when a call failed, either as a protocol error or as a tool error.
function failed(body: { error?: unknown; result?: { isError?: boolean } }): boolean {
  return body.error !== undefined || body.result?.isError === true;
}

describe("tools/list", () => {
  it("lists the four notes tools and the admin tool, with the right safety hints", async () => {
    const tools = resultOf((await mcpRequest("tools/list", {})).body).tools ?? [];
    const byName = Object.fromEntries(tools.map((t) => [t.name, t.annotations]));

    expect(Object.keys(byName).sort()).toEqual([
      "create_note",
      "delete_note",
      "get_note",
      "list_company_members",
      "list_notes",
    ]);
    expect(byName.list_notes).toMatchObject({ readOnlyHint: true });
    expect(byName.get_note).toMatchObject({ readOnlyHint: true });
    expect(byName.create_note).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(byName.delete_note).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(byName.list_company_members).toMatchObject({ readOnlyHint: true });
  });

  // ChatGPT refused to connect while a schema held a Unicode property escape
  // such as \p{Cc} in a "pattern". Those checks now run server-side only.
  it("advertises no Unicode property escapes in any schema", async () => {
    const result = resultOf((await mcpRequest("tools/list", {})).body);
    expect(JSON.stringify(result.tools)).not.toMatch(/\\\\[pP]\{/);
  });
});

describe("create_note and get_note", () => {
  it("saves a note in KV and reads it back in a separate request", async () => {
    const id = await createNote({
      title: "  Call with Ali at Karachi Foods ",
      body: "Wants a price list on Friday.\nPrefers WhatsApp.",
      kind: "call",
    });
    expect(id).toMatch(/^note_[0-9a-z]{15}$/);

    const note = resultOf((await callTool("get_note", { id })).body).structuredContent;
    expect(note).toMatchObject({
      id,
      title: "Call with Ali at Karachi Foods",
      body: "Wants a price list on Friday.\nPrefers WhatsApp.",
      kind: "call",
    });
  });

  it("defaults the kind to general", async () => {
    const id = await createNote({ title: "Office move", body: "New warehouse address from March." });
    const note = resultOf((await callTool("get_note", { id })).body).structuredContent;
    expect(note?.kind).toBe("general");
  });

  // Bad input never reaches KV: the schema rejects it with a clear error.
  it.each([
    ["no title", { body: "x" }],
    ["an empty title", { title: "   ", body: "x" }],
    ["a title over 100 characters", { title: "a".repeat(101), body: "x" }],
    ["a two-line title", { title: "one\ntwo", body: "x" }],
    ["a body over 2,000 characters", { title: "t", body: "a".repeat(2001) }],
    ["a body with hidden characters", { title: "t", body: "ok‮hidden" }],
    ["an unknown kind", { title: "t", body: "x", kind: "email" }],
  ])("rejects %s", async (_label, args) => {
    expect(failed((await callTool("create_note", args)).body)).toBe(true);
  });

  // Invalid input comes back as a tool result the model reads (isError), not
  // as a protocol error, and the message says how to fix the call.
  it.each([
    ["create_note", { title: "", body: "x" }, "The title can't be empty."],
    ["create_note", { title: "a".repeat(101), body: "x" }, "Shorten it and put the detail in the body."],
    ["create_note", { title: "t", body: "x", kind: "email" }, '"call"|"meeting"|"follow_up"|"general"'],
    ["get_note", { id: "abc" }, "A note ID looks like 'note_'"],
    ["list_notes", { limit: 51 }, "The limit can be at most 50."],
  ])("%s explains how to fix %j", async (tool, args, hint) => {
    const result = resultOf((await callTool(tool, args)).body);
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(hint);
  });

  it("rejects an ID in the wrong shape before looking it up", async () => {
    expect(failed((await callTool("get_note", { id: "abc" })).body)).toBe(true);
  });

  it("returns a recoverable error for a note that doesn't exist", async () => {
    const result = resultOf((await callTool("get_note", { id: "note_000000000000000" })).body);
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("list_notes");
  });
});

describe("list_notes", () => {
  it("lists notes newest first, without their text", async () => {
    const older = await createNote({ title: "Older", body: "first" });
    await new Promise((resolve) => setTimeout(resolve, 5)); // a later timestamp
    const newer = await createNote({ title: "Newer", body: "second" });

    const result = resultOf((await callTool("list_notes", {})).body).structuredContent;
    const notes = result?.notes as { id: string; body?: string }[];
    const ids = notes.map((n) => n.id);

    expect(ids.indexOf(newer)).toBeLessThan(ids.indexOf(older));
    expect(notes.every((n) => n.body === undefined)).toBe(true);
  });

  it("filters by kind", async () => {
    await createNote({ title: "A meeting", body: "x", kind: "meeting" });
    const followUp = await createNote({ title: "Send price list", body: "x", kind: "follow_up" });

    const result = resultOf((await callTool("list_notes", { kind: "follow_up" })).body).structuredContent;
    const notes = result?.notes as { id: string; kind: string }[];

    expect(notes.map((n) => n.id)).toContain(followUp);
    expect(notes.every((n) => n.kind === "follow_up")).toBe(true);
  });

  it("pages through notes with a cursor", async () => {
    for (const title of ["One", "Two", "Three"]) await createNote({ title, body: "x" });

    const first = resultOf((await callTool("list_notes", { limit: 2 })).body).structuredContent;
    expect(first?.notes).toHaveLength(2);
    expect(first?.nextCursor).toEqual(expect.any(String));

    const second = resultOf((await callTool("list_notes", { limit: 2, cursor: first?.nextCursor })).body);
    expect(second.structuredContent?.notes).not.toEqual(first?.notes);
  });

  it.each([[0], [51], [2.5]])("rejects a limit of %s", async (limit) => {
    expect(failed((await callTool("list_notes", { limit })).body)).toBe(true);
  });
});

describe("delete_note", () => {
  it("deletes a note so it can no longer be read", async () => {
    const id = await createNote({ title: "Temporary", body: "x" });

    const deleted = resultOf((await callTool("delete_note", { id })).body);
    expect(deleted.structuredContent).toEqual({ id, deleted: true });

    const after = resultOf((await callTool("get_note", { id })).body);
    expect(after.isError).toBe(true);
  });

  it("returns a recoverable error for a note that doesn't exist", async () => {
    const result = resultOf((await callTool("delete_note", { id: "note_000000000000000" })).body);
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("nothing was deleted");
  });
});
