import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { type NoteOwner, noteId, removeNote } from "../notes/store";
import { storageError, toolError } from "./errors";

export function registerDeleteNote(
  server: McpServer,
  kv: KVNamespace,
  owner: NoteOwner,
  onNotesChanged: () => void,
): void {
  server.registerTool(
    "delete_note",
    {
      title: "Delete a note",
      description:
        "Permanently delete one note by its ID. It cannot be undone, and it deletes only that one note, never several at once. " +
        "Use this only when the user asks to delete or remove a specific note. " +
        "If you don't have the ID, call list_notes first to find it.",
      inputSchema: z.object({ id: noteId }),
      outputSchema: z.object({ id: z.string(), deleted: z.boolean() }),
      // Destructive: hosts ask the user before running it. Idempotent: deleting
      // the same note twice leaves the same end state (the note is gone).
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ id }) => {
      let removed: boolean;
      try {
        removed = await removeNote(kv, owner, id);
      } catch (error) {
        // Deleting is idempotent, so a retry is always safe.
        return storageError("delete_note", error, "Try the same call again in a few seconds.");
      }
      if (!removed) {
        return toolError(
          `No note has the ID '${id}', so nothing was deleted. Call list_notes to see the IDs that exist.`,
        );
      }
      // Its note:// resource is gone too, so the resource list changed.
      onNotesChanged();
      return {
        content: [{ type: "text", text: `Deleted note ${id}.` }],
        structuredContent: { id, deleted: true },
      };
    },
  );
}
