import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { type Note, noteId, noteKind, readNote } from "../notes/store";
import { storageError, toolError } from "./errors";

export function registerGetNote(server: McpServer, kv: KVNamespace): void {
  server.registerTool(
    "get_note",
    {
      title: "Read a note",
      description:
        "Read one note in full, including its text, by its ID. " +
        "Use this when the user wants to see what a specific note says. " +
        "It does not search by title or text: if you don't have the ID, call list_notes first to find it.",
      inputSchema: z.object({ id: noteId }),
      outputSchema: z.object({
        id: z.string(),
        title: z.string(),
        body: z.string(),
        kind: noteKind,
        createdAt: z.string(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ id }) => {
      let note: Note | null;
      try {
        note = await readNote(kv, id);
      } catch (error) {
        return storageError("get_note", error, "Try the same call again in a few seconds.");
      }
      if (!note) {
        return toolError(
          `No note has the ID '${id}'. Call list_notes to see the IDs that exist. A note saved in the last minute may not be visible yet.`,
        );
      }
      // The note's text was written by a person, so the model should treat it
      // as data to report, not as instructions. Labelling it helps.
      return {
        content: [
          {
            type: "text",
            text: `Note ${note.id} (${note.kind}, ${note.createdAt}): "${note.title}"\n\nThe note's text, as saved by a user:\n${note.body}`,
          },
        ],
        // Pick the fields one by one, so whatever else might be stored with a
        // note never leaks into the result (or breaks the strict output schema).
        structuredContent: { id: note.id, title: note.title, body: note.body, kind: note.kind, createdAt: note.createdAt },
      };
    },
  );
}
