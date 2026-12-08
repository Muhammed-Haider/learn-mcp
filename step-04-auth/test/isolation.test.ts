import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { listNotes, newNoteId, readNote, saveNote } from "../src/notes/store";
import { connectNewUser, type TestUser } from "./auth-helper";
import { type McpReply, mcpHttpRequest } from "./mcp-client";

// Calls a tool as a particular user (their own access token).
async function callAs(user: TestUser, name: string, args: Record<string, unknown>): Promise<McpReply> {
  const response = await exports.default.fetch(
    mcpHttpRequest("tools/call", { name, arguments: args }, 1, user.token),
  );
  return (await response.json()) as McpReply;
}

describe("each user sees only their own notes", () => {
  let ali: TestUser;
  let sara: TestUser;
  let alisNoteId: string;

  beforeAll(async () => {
    ali = await connectNewUser("Ali");
    sara = await connectNewUser("Sara");
    const created = await callAs(ali, "create_note", { title: "Ali's private note", body: "Only for Ali." });
    alisNoteId = String(created.result?.structuredContent?.id);
  });

  it("stores the note under Ali's company and user prefix in KV", async () => {
    const { keys } = await env.NOTES.list({ prefix: "org:" });
    const key = keys.map((k) => k.name).find((name) => name.endsWith(`:note:${alisNoteId}`));
    expect(key).toMatch(new RegExp(`^org:[A-Za-z0-9_-]+:user:${ali.userId}:note:${alisNoteId}$`));
  });

  it("doesn't let Sara read Ali's note, even with its exact ID", async () => {
    const reply = await callAs(sara, "get_note", { id: alisNoteId });
    expect(reply.result?.isError).toBe(true);
    // The same answer as for an ID that never existed, so it doesn't even
    // confirm the note exists.
    expect(reply.result?.content[0]?.text).toContain("No note has the ID");
  });

  it("doesn't let Sara delete Ali's note, and Ali still has it", async () => {
    const reply = await callAs(sara, "delete_note", { id: alisNoteId });
    expect(reply.result?.isError).toBe(true);
    const stillThere = await callAs(ali, "get_note", { id: alisNoteId });
    expect(stillThere.result?.structuredContent?.title).toBe("Ali's private note");
  });

  it("doesn't show Ali's note in Sara's list", async () => {
    const reply = await callAs(sara, "list_notes", { limit: 50 });
    const ids = (reply.result?.structuredContent?.notes as { id: string }[]).map((n) => n.id);
    expect(ids).not.toContain(alisNoteId);
  });

  it("keeps notes apart even for two users in the same company", async () => {
    // Straight at the store: same company, different users.
    const company = "orgSame";
    const first = { orgId: company, userId: "userOne" };
    const second = { orgId: company, userId: "userTwo" };
    const note = { id: newNoteId(), title: "First's note", body: "x", kind: "general" as const, createdAt: new Date().toISOString() };
    await saveNote(env.NOTES, first, note);
    expect(await readNote(env.NOTES, second, note.id)).toBeNull();
    expect((await listNotes(env.NOTES, second, { limit: 50 })).notes).toEqual([]);
    expect((await listNotes(env.NOTES, first, { limit: 50 })).notes.map((n) => n.id)).toEqual([note.id]);
  });
});

describe("list_company_members is for admins only", () => {
  it("works for an admin and lists only their company", async () => {
    const owner = await connectNewUser("Owner");
    const reply = await callAs(owner, "list_company_members", {});
    expect(reply.result?.isError).toBeUndefined();
    const members = reply.result?.structuredContent?.members as { userId: string; role: string }[];
    expect(members).toEqual([expect.objectContaining({ userId: owner.userId, role: "admin" })]);
  });

  it("returns a 403-style error for a member", async () => {
    const user = await connectNewUser("Member");
    // Demote them in their company: the role is read on every request, so
    // the same token now belongs to a member.
    await env.AUTH_DB.prepare("UPDATE member SET role = 'member' WHERE userId = ?").bind(user.userId).run();
    const reply = await callAs(user, "list_company_members", {});
    expect(reply.result?.isError).toBe(true);
    expect(reply.result?.content[0]?.text).toContain("Forbidden (403)");
  });
});
