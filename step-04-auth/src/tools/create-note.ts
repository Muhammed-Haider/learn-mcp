import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { type Note, type NoteOwner, newNoteId, noteKind, saveNote } from "../notes/store";
import { storageError } from "./errors";

// Notes are written by people and later read back into the model's context, so
// keep out control and invisible format characters (line breaks and tabs are
// fine in the body). Hidden characters are a common way to smuggle
// instructions past a human reviewer.
//
// These checks use .refine(), not .regex(), on purpose. A .regex() is copied
// into the JSON schema the client sees as a "pattern", and Unicode property
// escapes like \p{Cf} are not supported by every client's validator, so
// ChatGPT rejected the whole server. .refine() runs only here on the server.
const HIDDEN_CHARS = /[\p{Cc}\p{Cf}]/u;
const HIDDEN_CHARS_EXCEPT_NEWLINES_AND_TABS = /[\p{Cf}\x00-\x08\x0B-\x1F\x7F]/u;

export function registerCreateNote(
  server: McpServer,
  kv: KVNamespace,
  owner: NoteOwner,
  onNotesChanged: () => void,
): void {
  server.registerTool(
    "create_note",
    {
      title: "Create a note",
      description:
        "Save a new account note, such as a summary of a call or meeting with a customer or a follow-up to do. " +
        "Use this when the user asks to write down, save, record or remember something. " +
        "Returns the new note's ID. It never changes an existing note: to replace one, create a new note and delete the old one with delete_note.",
      inputSchema: z.object({
        title: z
          .string()
          .trim()
          // Custom messages, because the model reads them to fix its call.
          .min(1, "The title can't be empty. Give a short one-line title.")
          .max(100, "The title is over 100 characters. Shorten it and put the detail in the body.")
          .refine((s) => !HIDDEN_CHARS.test(s), "The title must be one line of visible characters, with no line breaks.")
          .describe("A short one-line title, for example 'Call with Ali at Karachi Foods'. At most 100 characters."),
        body: z
          .string()
          .trim()
          .min(1, "The body can't be empty. Put the note's text in it.")
          .max(2000, "The body is over 2,000 characters. Shorten it, or split it into two notes.")
          .refine(
            (s) => !HIDDEN_CHARS_EXCEPT_NEWLINES_AND_TABS.test(s),
            "The body may contain visible characters, line breaks and tabs only.",
          )
          .describe("The note itself, in plain text. Line breaks are allowed. At most 2,000 characters."),
        kind: noteKind
          .default("general")
          .describe(
            "What the note records: 'call', 'meeting', 'follow_up' (something still to do) or 'general'. Defaults to 'general'.",
          ),
      }),
      outputSchema: z.object({
        id: z.string(),
        title: z.string(),
        kind: noteKind,
        createdAt: z.string(),
      }),
      // Adds data but never overwrites or deletes any. Not idempotent: calling
      // it twice saves two notes.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ title, body, kind }) => {
      const note: Note = { id: newNoteId(), title, body, kind, createdAt: new Date().toISOString() };
      try {
        await saveNote(kv, owner, note);
      } catch (error) {
        // create_note isn't idempotent, so a blind retry could save the note
        // twice. Point the model at a check first.
        return storageError(
          "create_note",
          error,
          "The note may or may not have been saved: call list_notes to check before creating it again.",
        );
      }
      // A new note is a new note:// resource, so the resource list changed.
      onNotesChanged();
      return {
        content: [{ type: "text", text: `Saved ${kind} note ${note.id}: "${title}".` }],
        structuredContent: { id: note.id, title, kind, createdAt: note.createdAt },
      };
    },
  );
}
