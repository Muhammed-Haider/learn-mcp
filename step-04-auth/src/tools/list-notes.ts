import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { type NoteOwner, type NotesPage, listNotes, noteKind } from "../notes/store";
import { storageError } from "./errors";

const noteSummary = z.object({ id: z.string(), title: z.string(), kind: noteKind, createdAt: z.string() });

export function registerListNotes(server: McpServer, kv: KVNamespace, owner: NoteOwner): void {
  server.registerTool(
    "list_notes",
    {
      title: "List notes",
      description:
        "List the user's own saved account notes, newest first, showing each note's ID, title, kind and creation time but not its text. " +
        "Use this when the user asks what notes exist, or to find a note's ID before calling get_note or delete_note. " +
        "To read a note's full text, call get_note with its ID.",
      inputSchema: z.object({
        kind: noteKind
          .optional()
          .describe("Only list notes of this kind: 'call', 'meeting', 'follow_up' or 'general'. Leave it out for all kinds."),
        limit: z
          .number()
          .int("The limit must be a whole number from 1 to 50.")
          .min(1, "The limit must be at least 1.")
          .max(50, "The limit can be at most 50. Use the nextCursor to see more.")
          .default(10)
          .describe("How many notes to look at, from 1 to 50. Defaults to 10."),
        cursor: z
          .string()
          .min(1)
          .max(1024)
          .optional()
          .describe("The nextCursor from a previous list_notes call, to get the next page. Leave it out for the first page."),
      }),
      outputSchema: z.object({
        notes: z.array(noteSummary),
        nextCursor: z.string().nullable(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ kind, limit, cursor }) => {
      let page: NotesPage;
      try {
        page = await listNotes(kv, owner, { limit, cursor, kind });
      } catch (error) {
        // A cursor is opaque and expires, so a stale or made-up one is the
        // likely cause when one was passed.
        return cursor
          ? storageError(
              "list_notes",
              error,
              "The cursor may be invalid or expired: call list_notes again without a cursor to start from the newest notes.",
            )
          : storageError("list_notes", error, "Try the same call again in a few seconds.");
      }
      const { notes, nextCursor } = page;

      const lines = notes.map((n) => `- ${n.id}: "${n.title}" (${n.kind}, ${n.createdAt})`);
      const more = nextCursor
        ? "More notes exist: call list_notes again with the nextCursor to see them."
        : "That is all the notes.";
      const text =
        notes.length === 0
          ? `No ${kind ? `${kind} ` : ""}notes on this page. ${more}`
          : `${notes.length} note${notes.length === 1 ? "" : "s"}:\n${lines.join("\n")}\n${more}`;

      return { content: [{ type: "text", text }], structuredContent: { notes, nextCursor } };
    },
  );
}
