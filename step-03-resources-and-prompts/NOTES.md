Live MCP URL: https://learn-mcp-step-03.iamhaider072.workers.dev/mcp

# Step 03 notes: resources and prompts

The step 2 notes server now offers the same notes in all three MCP ways: four **tools** (the model picks), a **resource** per note at `note://{id}` (the person or app picks), and one **prompt**, `summarize_notes` (the person picks).

> ⚠️ Still no sign-in (that comes in step 4), so anyone with the URL can read, add and delete notes. Use made-up test notes only.

## What was added

- `src/resources/notes.ts`: the `note://{id}` resource template. `resources/list` shows the newest 100 notes; `resources/read` returns one note as Markdown, marked private and uncached. A malformed or missing note is error `-32602`.
- `create_note` and `delete_note` send `notifications/resources/list_changed` through the handler's `notify` controls. The event bus lives in one Worker instance's memory, so only a client with an open `subscriptions/listen` stream on that same instance hears it. That's fine for this step: clients re-read `resources/list` anyway. Reaching every listener needs a shared place to hold the streams, such as a Durable Object (step 11).
- To watch it arrive locally: start `npm run dev`, open a `subscriptions/listen` stream with `resourcesListChanged: true`, then create a note from a second terminal. The stream shows `notifications/subscriptions/acknowledged` and then `notifications/resources/list_changed`. (Checked with `wrangler dev` on 2 December 2026. The automated tests can't hold a stream open across two requests, so they check that the server asks to notify instead.)
- `src/prompts/summarize-notes.ts`: the `summarize_notes` prompt. Its optional `tag` argument filters by note kind (`call`, `meeting`, `follow_up`, `general`), because notes have a kind and no tags. Clients that support completion suggest the four kinds. The message tells the model to page through `list_notes`, read each note through an attached `note://` resource or `get_note`, group the summary by kind, list open follow-ups and cite note IDs.

## Why MCP prompts are rarely used today

- **Someone has to go looking for them.** A prompt only runs when a person opens a menu (often a slash menu), finds it and picks it. Most people never open that menu, so a useful prompt sits unused.
- **Clients show them differently, or not at all.** Each app decides how to present prompts. Some show a slash menu, some show them somewhere else, and some don't show them. A server author can't count on people seeing one.
- **They are fixed text, fetched up front.** `prompts/get` returns finished messages before the work starts. The prompt can't react to what the model finds along the way, and it doesn't help when the person simply asks in their own words ("what happened with my accounts this week?"), which is how most people actually work.
- **The model can't reach for one itself.** Prompts are user-controlled by design, so when the model needs a procedure halfway through a task, it can't pick one up.

They are still in the spec and not deprecated, but they are a niche feature now.

## How a skill served over MCP (step 10) differs

| | MCP prompt (this step) | Skill over MCP (step 10) |
| --- | --- | --- |
| **Who picks it** | The person, from the client's prompt menu | The model, when the task matches the skill's description (the person can still name it) |
| **When it loads** | All at once, when the person picks it: `prompts/get` returns the whole message | In stages: only the skill's name and description are visible up front, and the model reads the full instructions (a `skill://` resource) only when it decides the skill is needed |
| **What it carries** | One block of message text | Instructions plus any files it needs (examples, templates, reference data), read as needed |
| **Across clients** | Depends on each client having a prompt menu | Rides on resources and the model's own choice, so it works anywhere the model can read resources, with no special menu |

**Why skills work better across clients.** A prompt needs the client to build a menu for it and the person to use that menu. A skill needs neither: it is read like any other resource, and the model decides when to use it from its description, the same way it picks tools. Loading only the description up front also keeps the context small, so a server can offer many skills without filling the model's context. The Skills over MCP extension is still rolling out to clients, so step 10 checks which clients support it.

## Tool, resource or prompt?

The rule: **tools** are for anything the model should decide to do (especially anything with side effects or parameters the model chooses), **resources** are for data with an address that a person or app chooses to add to the chat, and **prompts** are for a task the person chooses to start.

| Feature | Primitive | Why |
| --- | --- | --- |
| `list_notes` | Tool | The model decides when it needs the list, and it picks the parameters (`kind`, `limit`, `cursor`). The resource list can't page or filter, so this has to stay a tool. |
| `get_note` | Tool | Read-only, but the model needs to fetch a note by itself in the middle of a task (for example while running `summarize_notes`). Many clients don't let the model read resources on its own, so a tool is the dependable way. |
| `create_note` | Tool | It changes data. Anything with side effects must be a tool, so the host can show it and ask before it runs. Never a resource or a prompt. |
| `delete_note` | Tool | It destroys data, so it is a tool marked `destructiveHint: true`, which makes hosts confirm with the person first. |
| `note://{id}` | Resource (template) | A note is data with a stable address that the person wants to attach on purpose ("look at this note"). Nothing changes when it is read. |
| `summarize_notes` | Prompt | A task the person starts ("summarize my notes"), not something the model should decide to do by itself. It only writes a message and does nothing on the server. |
| `src/examples/bad-create-note.ts` | Nothing | A deliberately bad example kept for comparison. It is not registered and must stay that way. |

`get_note` and the `note://` resource deliberately expose the same data: one is the model's way in, the other is the person's.

### Suggested moves

1. **`summarize_notes` → a skill in step 10.** It is a reusable procedure, which is exactly what skills are for. As a skill, the model can use it whenever someone asks for a summary in their own words, not only when they find it in a menu. Keep the prompt for this step.
2. **Done in review:** `get_note` and the `note://` resource now share one formatter, `src/notes/format.ts`, so both label the note's text as data written by a user, not instructions.
3. **Nothing else should move.** The four tools fit as tools, and making `list_notes` a resource would lose filtering and paging.

## How ChatGPT shows resources and prompts

ChatGPT doesn't show notes as separate resources or offer the summarize_notes prompt; it only uses the notes tools.



## Reflection

- **What I learned:** The difference between a tool, a resource and a prompt: [who picks each one, in your words].
- **What was hard and how I got past it:** The summarize_notes prompt failed [what happened], and I got past it by [what you did].
- **What I'll learn next on my own:** Once I complete step 4, I want to learn to understand code better, because I lost the habit of looking at the code.