# Step 14 notes: long-running work with MCP Tasks

Live server: https://learn-mcp-step-14.iamhaider72.workers.dev/mcp
Route: FDE Hackathon
Hours: 2 in total

## What I built and how to run it

`generate_sales_report` starts the step 13 Workflow as an MCP task. A client that supports Tasks gets a task handle right away, follows the progress, can cancel, and gets the report as the task's result. The step 13 tools stay for clients without Tasks.

The parts:

- **`generate_sales_report`**: makes a report for a range of months, up to 60. It answers with a task if the client supports Tasks, and with a run ID if not.
- **`src/tasks/report-tasks.ts`**: answers `tasks/get`, `tasks/update` and `tasks/cancel`.
- **The question about a long period**: a report over more than 12 months first asks its starter to confirm, and shows the number of orders. The question waits 24 hours.
- **TaskStatus widget** (`widgets/src/task-status/`): shows the progress and then the report.
- **Migration `0015_report_periods.sql`**: adds the range of months, the order counts and the user's answer to `reports`, and the statuses `awaiting_input` and `cancelled`.
- **Package updates**: `@modelcontextprotocol/server` 2.4.0 to 2.6.0 and `agents` 0.34.1 to 0.38.1.

To run it: `npm install`, `npm run dev`, `npm run typecheck`, `npm run deploy`. Apply migrations with `npm run db:migrate:all`. The first deploy of a new Worker also needs `-- --secrets-file .secrets/deploy.env`.

To test it: `npm run test:local` uses a throwaway Postgres in Docker on this computer, because every trip to Neon is slow from far away. Add `-- <files>` for some files only. `npm test` runs the same tests on Neon.

To watch the runs: `npx cf workflows instances list --workflow-name learn-mcp-step-14-generate-sales-report`

## My decisions

- **Cancelling also stops the Workflow run.** Otherwise it is a mismatch: the status shows cancelled but actually it is running.
- **Only the person who started a report can see its task, answer it or cancel it, not even an admin.** They should be the only person, because they started it. Why should others interfere?
- **I used Docker for all the tests except the last one.** The last full run is without it, on Neon.

## Resources

All of them belong to step 14 only, so earlier steps keep working:

- Worker `learn-mcp-step-14` and Workflow `learn-mcp-step-14-generate-sales-report`
- Queues `learn-mcp-step-14-order-imports` and `learn-mcp-step-14-order-imports-dlq`
- D1 `learn-mcp-step-14-auth` (sign-in data) and a KV namespace for the settings cache
- A `step-14` branch in each of the Neon projects `stockroom-2` (shared tier) and `stockroom-enterprise-2` (dedicated tier)
- One Hyperdrive config for each Neon database, both with caching off

## How a task maps to a report

One ID is used three times: task ID = report ID in Neon = Workflow run ID. Nothing is kept in memory, so any copy of the Worker can answer.

| The report | The task |
|---|---|
| Being built | `working`, with the step and the orders read so far |
| Waiting for the user's answer | `input_required`, with the form |
| Draft saved, and later published, refused or expired | `completed`, with the saved report as the result |
| Can't be made, for example no orders in the period | `completed`, with an error result that says why |
| Its work broke off or kept failing | `failed`, with the reason |
| Cancelled, or the answer was no | `cancelled`, with the reason |

- **Progress** comes from what the Workflow's steps save in Neon, so a repeated step counts nothing twice.
- **The answer** is saved in Neon first, and then an event wakes the run. The run reads the answer from Neon, never from the event.
- **Cancelling** marks the report cancelled in Neon first and then terminates the Workflow run, so a late step can't bring it back. It doesn't touch a draft that is already saved.
- **Without Tasks**, `generate_sales_report` returns a run ID for `get_report_status`. For a long period it asks in words and starts nothing until the user agrees.

## The TaskStatus widget

It shows real order counts while the report is built, then the totals, the months and the top products and customers. A draft is labelled "Draft". It asks for the status every 5 seconds while the report is built, and stops when nothing more will change soon.

It is on `get_report_status` because Claude's docs say that, for a tool with an MCP App view, calls from a claude.ai chat leave the Tasks extension out ([MCP tasks for server authors](https://code.claude.com/docs/en/mcp#mcp-tasks-for-server-authors)).

## A bug found before testing: the empty checkbox

The form's checkbox was a required field. A client may leave an unticked box out of its answer, and the server refused such an answer, so the report kept waiting. Now the field is optional, and only a ticked box means yes. It was found in [Claude's docs on forms](https://claude.com/docs/connectors/building/elicitation), not by a user. Tests cover it. It hasn't been tried in a client.

## Tests

Every run during the work used the local Postgres in Docker. Only the last full run is without Docker, on Neon:

- **Before any task code, on the copy of step 13:** 37 files, 354 of 354 tests passed.
- **After the task-based report:** 367 of 368 passed. The one failure was a mistake in the test's own setup, a published report without an approver. It was fixed and passed in the rerun.
- **After progress, confirmation and cancelling:** the full run passed, 39 files.
- **After the widget, after the last cross-company and cancel tests, and after the checkbox fix:** only the affected files were run, and they passed.
- **Final full run on Neon (`npm test`, 30 December 2026):** 39 files, 404 of 404 tests passed, in about 48 minutes.

## Tested in Claude and ChatGPT (30 Dec 2026)

| | Claude | ChatGPT |
|---|---|---|
| Period | December 2025 to December 2026 | November 2025 to December 2026 |
| Start | A form from the server: 13 months, 184 orders | ChatGPT asked first: 14 months, 184 orders |
| Watch | The widget: "Waiting for an answer" | The widget changed to the draft by itself, while ChatGPT's text below it still said "running" |
| Cancel | "Cancelled", and Cloudflare shows the run as terminated | The answer was no, and no report was started |
| Retrieve | A draft with 184 orders and 1,094 units, the same as in Neon | The same: 184 orders and 1,094 units |

Each app used its own company with the demo data. In ChatGPT this was the way for clients without Tasks: the question came before anything started, and ChatGPT drew its own buttons for it. A report that is already running wasn't cancelled there, because that needs Tasks.

Client support: Tasks worked in Claude. OpenAI's page on [building an MCP server](https://developers.openai.com/plugins/build/mcp-server) didn't mention Tasks when it was read on 30 December 2026. On that day the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) listed no Tasks support for Claude or ChatGPT, so it was behind what Claude does.

## Tenant isolation

- `tasks/get`, `tasks/update` and `tasks/cancel` look the ID up in Neon under row-level security, with the company and user from the verified token, and only then ask Cloudflare about the run.
- Another company's task ID, a colleague's and a made-up one all get the same "Task not found".
- A test tries to read, answer and cancel another company's task with a real run behind it. The run goes on, and its owner still gets the report.

## Authority at run time

- When the answer arrives, the run checks that it came from the person who started the task and that they are still a member of the company.
- A test removes the user while the task waits in `input_required`. The task is cancelled with the reason, even though the answer was yes, and the user's next calls are refused.
- The step 13 checks before the draft is saved and before it is published are unchanged.
- This is proven by tests (`test/sales-report-control.test.ts`), not live.

## Known gaps

- If a user is removed and nobody answers, the task is only marked cancelled when the 24 hours are over. Until then the removed user can't reach it.
- A client without Tasks can't cancel a report that is already running.
- The demo data makes a report in seconds, so cancelling in the middle of the work is proven by a test, not live.
- `compatibilityDate` is 2026-12-06, not the day the step was created, because the test runtime doesn't accept later dates yet.

## Practice

Practice: not done for this step

## Reflection

- What I learned: I learned about Tasks and how they show statuses fast, instead of using a tool, which was not standard: we have to build it for every server. Tasks are standard.
- What was hard, and how I got past it: Full test runs on Neon were very slow, so I moved to Postgres in Docker.
- What I will learn next on my own: I will learn Events next.
