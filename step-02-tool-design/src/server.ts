import { env } from "cloudflare:workers";
import { McpServer } from "@modelcontextprotocol/server";
import { registerCreateNote } from "./tools/create-note";
import { registerDeleteNote } from "./tools/delete-note";
import { registerGetNote } from "./tools/get-note";
import { registerListNotes } from "./tools/list-notes";

// The factory createMcpHandler calls on every request. It must build a NEW
// server each time: an McpServer can be connected to only one transport at a
// time, so a shared instance makes overlapping requests fail (or worse, keeps
// one request's state around for the next).
//
// The notes live in the NOTES KV namespace, never in a variable here. The
// binding comes from `env` imported from cloudflare:workers, because the
// handler is created once at module level and calls this without an env.
export function createServer(): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-02", version: "1.0.0" });
  registerListNotes(server, env.NOTES);
  registerGetNote(server, env.NOTES);
  registerCreateNote(server, env.NOTES);
  registerDeleteNote(server, env.NOTES);
  return server;
}
