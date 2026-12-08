import { env } from "cloudflare:workers";
import { McpServer } from "@modelcontextprotocol/server";
import type { Caller } from "./auth/caller";
import { registerSummarizeNotes } from "./prompts/summarize-notes";
import { registerNoteResources } from "./resources/notes";
import { registerCreateNote } from "./tools/create-note";
import { registerDeleteNote } from "./tools/delete-note";
import { registerGetNote } from "./tools/get-note";
import { registerListCompanyMembers } from "./tools/list-company-members";
import { registerListNotes } from "./tools/list-notes";

// The factory createMcpHandler calls on every request. It must build a NEW
// server each time: an McpServer can be connected to only one transport at a
// time, so a shared instance makes overlapping requests fail (or worse, keeps
// one request's state around for the next).
//
// The notes live in the NOTES KV namespace, never in a variable here. The
// binding comes from `env` imported from cloudflare:workers, because the
// handler is created once at module level and calls this without an env.
//
// `caller` is the verified user, company and role for this request (see
// src/auth/caller.ts). It comes from the access token and the membership
// table, never from tool arguments. The notes tools and resources get it as
// the notes' owner, so every KV key they touch is under
// org:<orgId>:user:<userId>:, and each user only ever sees their own notes.
//
// `onNotesChanged` is called after a note is created or deleted, so the
// handler can tell listening clients that the resource list changed.
export function createServer(caller: Caller, onNotesChanged: () => void): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-04", version: "1.0.0" });
  registerListNotes(server, env.NOTES, caller);
  registerGetNote(server, env.NOTES, caller);
  registerCreateNote(server, env.NOTES, caller, onNotesChanged);
  registerDeleteNote(server, env.NOTES, caller, onNotesChanged);
  registerNoteResources(server, env.NOTES, caller);
  registerSummarizeNotes(server);
  registerListCompanyMembers(server, env.AUTH_DB, caller);
  return server;
}
