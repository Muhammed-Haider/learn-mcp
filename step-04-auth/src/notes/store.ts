import { z } from "zod";

// Everything the tools know about how notes are stored lives in this file, so
// the tools stay about the model's view (inputs, outputs, errors) and a later
// step can swap the store without touching them.

// The kinds of note a Stockroom sales rep writes. An enum, not free text, so
// the model picks from a known list and list_notes can filter on it reliably.
export const NOTE_KINDS = ["call", "meeting", "follow_up", "general"] as const;
export const noteKind = z.enum(NOTE_KINDS);
export type NoteKind = z.infer<typeof noteKind>;

// IDs look like note_ followed by 15 lowercase letters or digits. The schema
// checks the exact shape, so a made-up or mistyped ID fails before any lookup.
export const noteId = z
  .string()
  .regex(/^note_[0-9a-z]{15}$/, "A note ID looks like 'note_' followed by 15 letters or digits.")
  .describe("The note's ID, exactly as returned by list_notes or create_note, for example 'note_0l3x9k2a1b7c4d5'.");

export interface Note {
  id: string;
  title: string;
  body: string;
  kind: NoteKind;
  createdAt: string; // ISO 8601, UTC
}

// The fields list_notes shows. They are copied into each key's KV metadata,
// so listing never has to read every note's body.
export type NoteSummary = Omit<Note, "body">;

// Whose notes these are. Always the verified caller (see src/auth/caller.ts),
// never something a tool was given as input.
export interface NoteOwner {
  orgId: string;
  userId: string;
}

// Every key starts with the company and the user:
//   org:<orgId>:user:<userId>:note:<noteId>
// so one user's notes live under their own prefix, and listing that prefix
// can only ever return their notes. Another user's note isn't "hidden": it is
// simply under a key this user's code never builds.
const SAFE_ID = /^[A-Za-z0-9_-]+$/;
function prefixFor(owner: NoteOwner): string {
  // IDs come from Better Auth and are letters and digits. Refuse anything
  // else, so an odd ID can never add a ":" and reach into another prefix.
  if (!SAFE_ID.test(owner.orgId) || !SAFE_ID.test(owner.userId)) {
    throw new Error("Refusing to build a notes key from an unexpected company or user ID");
  }
  return `org:${owner.orgId}:user:${owner.userId}:note:`;
}
const keyFor = (owner: NoteOwner, id: string) => `${prefixFor(owner)}${id}`;

// KV lists keys in alphabetical order. Starting the ID with the time counted
// DOWN from a far-future moment makes newer notes sort first, so list_notes
// returns the newest notes without sorting. The random tail keeps two notes
// created in the same millisecond apart.
const FAR_FUTURE_MS = 9_999_999_999_999; // the year 2286
export function newNoteId(now = Date.now()): string {
  const countdown = (FAR_FUTURE_MS - now).toString(36).padStart(9, "0");
  const random = crypto.randomUUID().replaceAll("-", "").slice(0, 6);
  return `note_${countdown}${random}`;
}

export async function saveNote(kv: KVNamespace, owner: NoteOwner, note: Note): Promise<void> {
  const summary: NoteSummary = {
    id: note.id,
    title: note.title,
    kind: note.kind,
    createdAt: note.createdAt,
  };
  await kv.put(keyFor(owner, note.id), JSON.stringify(note), { metadata: summary });
}

export async function readNote(kv: KVNamespace, owner: NoteOwner, id: string): Promise<Note | null> {
  return kv.get<Note>(keyFor(owner, id), "json");
}

// Returns false when there was nothing to delete, so the tool can say so.
export async function removeNote(kv: KVNamespace, owner: NoteOwner, id: string): Promise<boolean> {
  const key = keyFor(owner, id);
  // KV's delete succeeds even for a missing key, so check first. A note created
  // a moment ago in another region may not be visible yet (KV is eventually
  // consistent), which the tool's error message mentions.
  if ((await kv.get(key)) === null) return false;
  await kv.delete(key);
  return true;
}

export interface NotesPage {
  notes: NoteSummary[];
  nextCursor: string | null; // null when there are no more notes
}

export async function listNotes(
  kv: KVNamespace,
  owner: NoteOwner,
  options: { limit: number; cursor?: string; kind?: NoteKind },
): Promise<NotesPage> {
  const page = await kv.list<NoteSummary>({
    prefix: prefixFor(owner),
    limit: options.limit,
    cursor: options.cursor,
  });
  const notes = page.keys
    .map((key) => key.metadata)
    .filter((meta): meta is NoteSummary => meta !== undefined)
    // The kind filter runs on this page only, so a filtered page can hold
    // fewer than `limit` notes even when more exist on later pages.
    .filter((meta) => options.kind === undefined || meta.kind === options.kind);
  return { notes, nextCursor: page.list_complete ? null : page.cursor };
}

