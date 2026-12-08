import {
  type McpServer,
  ProtocolError,
  ProtocolErrorCode,
  ResourceNotFoundError,
  ResourceTemplate,
} from "@modelcontextprotocol/server";
import { formatNote } from "../notes/format";
import { listNotes, type Note, type NoteOwner, type NoteSummary, noteId, readNote } from "../notes/store";

// Every note is also a resource at note://{id}. A tool is picked by the model;
// a resource is picked by the person or the app, which lists the notes and
// attaches the ones the user chooses to the chat. Same data, different control.

export const noteUri = (id: string) => `note://${id}`;

// resources/list returns at most this many notes, newest first. The SDK's
// resources/list doesn't pass the client's cursor to a template's list
// callback, so we can't page here: we show the newest notes, and the
// list_notes tool still pages through all of them.
const LIST_LIMIT = 100;

// When Workers KV itself fails. Resources answer with a protocol error (there
// is no isError result for them), so log the raw error for you and give the
// client a short message it can show.
function storageUnavailable(what: string, error: unknown): ProtocolError {
  console.error(`${what}: Workers KV call failed`, error);
  return new ProtocolError(
    ProtocolErrorCode.InternalError,
    `The notes store didn't respond, so ${what} couldn't finish. Try again in a few seconds.`,
  );
}

export function registerNoteResources(server: McpServer, kv: KVNamespace, owner: NoteOwner): void {
  server.registerResource(
    "note",
    new ResourceTemplate("note://{id}", {
      list: async () => {
        let notes: NoteSummary[];
        try {
          ({ notes } = await listNotes(kv, owner, { limit: LIST_LIMIT }));
        } catch (error) {
          throw storageUnavailable("listing notes", error);
        }
        return {
          resources: notes.map((note) => ({
            uri: noteUri(note.id),
            // Clients such as Claude show `name` on the attachment card, so use
            // the note's title there. The ID is still in the URI.
            name: note.title,
            title: note.title,
            description: `${note.kind} note from ${note.createdAt.slice(0, 10)}`,
            mimeType: "text/markdown",
            annotations: { lastModified: note.createdAt },
          })),
        };
      },
    }),
    {
      title: "Account note",
      description: "One saved account note (a call, meeting, follow-up or general note), as Markdown.",
      mimeType: "text/markdown",
      // Notes change whenever one is created or deleted, and from step 4 they
      // belong to one user, so never let a shared cache keep a copy.
      cacheHint: { ttlMs: 0, cacheScope: "private" },
    },
    async (uri, { id }) => {
      // The spec says servers MUST validate resource URIs. Reuse the tools'
      // ID schema, so a made-up or malformed ID never reaches KV.
      const parsed = noteId.safeParse(id);
      if (!parsed.success) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          `'${uri.href}' is not a note URI. Note URIs look like note://note_ followed by 15 letters or digits.`,
          { uri: uri.href },
        );
      }
      let note: Note | null;
      try {
        note = await readNote(kv, owner, parsed.data);
      } catch (error) {
        throw storageUnavailable("reading the note", error);
      }
      // Never return empty contents for a missing note: the spec requires an
      // error, so "exists but empty" and "doesn't exist" can't be confused.
      if (!note) throw new ResourceNotFoundError(uri.href);
      return {
        contents: [{ uri: uri.href, mimeType: "text/markdown", text: formatNote(note) }],
      };
    },
  );
}
