Live MCP URL: https://learn-mcp-step-02.iamhaider072.workers.dev/mcp

# Step 02 notes: designing good tools

Step 01's demo tools are replaced by four notes tools that Stockroom's sales reps can use for account notes. The notes are stored in Workers KV.

> ⚠️ This server has no sign-in yet (that comes in step 4), so anyone with the URL can read, add and delete notes. Use made-up test notes only, never real customer data.

## How it works

- `src/index.ts` creates `createMcpHandler` once and serves it at `/mcp`. Every other path returns 404.
- `src/server.ts` builds a fresh `McpServer` on every request and registers the four tools, passing them the `NOTES` KV binding.
- `src/notes/store.ts` is the only file that knows how notes are stored: one KV key per note (`note:<id>`), with the title, kind and date copied into the key's metadata so listing never reads note bodies. IDs count down from a far-future time, so KV's alphabetical order is newest first.
- `src/tools/` has one file per tool, plus `errors.ts` for the shared error replies.

| Tool | What it does | Hints |
| --- | --- | --- |
| `list_notes` | Newest first, without the text. Optional `kind` filter, `limit` 1 to 50 (default 10), `cursor` for the next page | read-only |
| `get_note` | One full note by `id` | read-only |
| `create_note` | `title` (1 to 100 characters, one line), `body` (1 to 2,000), `kind` (`call`, `meeting`, `follow_up` or `general`) | writes, not destructive |
| `delete_note` | One note by `id` | destructive |

Every tool returns a short text summary plus `structuredContent` that matches its `outputSchema`. Invalid input, a missing note or a KV failure comes back as an `isError` result that says what to do next.

## Why the notes are in KV, not memory

Cloudflare runs many copies of the Worker around the world and stops them whenever it likes. A note kept in a variable would live in one copy only: the next request may reach another copy that never saw it, and a restart wipes it. KV is shared by every copy. It is eventually consistent (a change can take up to a minute to reach other regions), which is fine for notes.

## Run, test and deploy

```powershell
npm install
npm run dev        # http://localhost:8787/mcp (local KV, no namespace needed)
npm run typecheck
npm test
```

To deploy, create the namespace once with `npx wrangler kv namespace create NOTES`, put its `id` in `wrangler.jsonc`, then run `npm run deploy`.

`test/tools.test.ts` covers every tool, the safety hints, invalid input and its messages, paging and the kind filter. `test/stateless.test.ts` sends 20 overlapping `create_note` calls (from new and older clients) and reads each note back in a separate request.

## Connecting ChatGPT: a lesson

ChatGPT refused the server ("Some app settings were rejected") while `create_note`'s schema held Unicode patterns such as `\p{Cc}`. A Zod `.regex()` is copied into the JSON schema the client sees, and not every client can read those patterns. The hidden-character checks now use `.refine()`, which runs only on the server, and a test makes sure no `\p{` pattern is advertised again. Step 01's `greet` still has one.

## Bad tool vs good tool

I wrote a deliberately bad twin of `create_note` in [`src/examples/bad-create-note.ts`](src/examples/bad-create-note.ts). It is not registered on the server. The good version is [`src/tools/create-note.ts`](src/tools/create-note.ts).

| | Bad: `save` | Good: `create_note` |
| --- | --- | --- |
| Name | `save`: save what, where? | `create_note`: a verb and the thing it acts on |
| Description | None | What it saves, when to use it, what it returns, and what it never does (change an existing note) |
| Inputs | `key`, `text`, `type` and `extra`, all unlimited, none described | `title` (1 to 100 characters, one line), `body` (1 to 2,000), `kind` from a fixed list with a default, each described |
| Who picks the ID | The model invents a `key`, and a repeated key silently overwrites a note | The server makes a unique, sortable ID |
| Annotations | None, so hosts assume the worst | Not read-only, not destructive, not idempotent |
| Result | `"ok"` | A one-line summary plus `structuredContent` with the new ID |
| Errors | Anything goes in, so nothing is caught | Bad input is rejected with a message that says how to fix it |

### Why the good version gets called correctly more often

- **The model picks tools by reading them, not the code.** With no description, `save` gives the model only one word. It might call `save` to save a file, a setting or a preference, or skip it when the user says "write down that Ali wants a price list". `create_note` says what it is for and lists the trigger words (write down, save, record, remember).
- **Tight schemas turn guesses into choices.** A free-text `type` gets "Call", "phone", "call log" and "followup" on different days, so nothing can filter on it later. An enum gives the model four exact options. Length limits stop a whole conversation being pasted into one field.
- **Every field the model has to invent is a chance to get it wrong.** `save` makes the model choose a `key`, and reusing one overwrites an earlier note with no warning. `create_note` never asks for an ID, so it can't collide.
- **Results are what the next call is built on.** After `"ok"` the model has nothing to pass to a later read or delete. `create_note` returns the ID, so "now delete that note" works on the next turn.
- **Hints and errors keep the user safe and the model on track.** With no annotations, a host has to treat `save` as possibly destructive and ask the user every time. When `create_note` gets bad input, the model reads what to fix and retries correctly, instead of a call that quietly saves junk.

## Reflection
- What I learned: Generally I learned that understanding code and what problem we are solving is extremely important the hardest part  . 
- What was hard and how I got past it: Exactly understanding the code and what you have to do is slow down and let it sink in and try to attack it and understand it from multiple fronts . 
- What I'll learn next on my own:  Really deeply understanding the code and going extra mile on that . Deep understanding of the problem you are solving and the code .