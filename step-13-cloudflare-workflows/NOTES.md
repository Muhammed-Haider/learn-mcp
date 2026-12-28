# Step 13 notes: durable sales reports with Cloudflare Workflows

Live server: https://learn-mcp-step-13.iamhaider72.workers.dev/mcp
Route: FDE Hackathon
Hours: 5 in total

## What I built and how to run it

Workflows is a new concept for me. I built a Workflow that makes a year's sales report. I ask Claude for a report, and `start_sales_report` starts the Workflow and returns a run ID. `get_report_status` shows how far it has got, and then the draft. `approve_report` lets an admin approve it, and then it is published.

The parts:

- **`GenerateSalesReport`** (`src/reports/workflow.ts`): a Workflow that reads a year of orders in pages, adds them up, saves a draft, waits for an admin's approval and publishes the report.
- **`start_sales_report`**: records the report, starts its run and returns a run ID right away.
- **`get_report_status`**: shows the current step, why a report stopped, and a short summary once there is a draft.
- **`approve_report`**: for admins only. It sends the approval that the run is waiting for.
- **Migration `0014_reports.sql`**: the `reports` table.

To run it: `npm install`, `npm run dev`, `npm run typecheck`, `npm test`, `npm run deploy`. Apply migrations with `npm run db:migrate:all`. The first deploy of a new Worker also needs `-- --secrets-file .secrets/deploy.env`.

To watch the runs:

- `npx cf workflows instances list --workflow-name learn-mcp-step-13-generate-sales-report`
- `npx cf workflows instances get <run-id> --workflow-name learn-mcp-step-13-generate-sales-report`

## My decisions

The approval waits 7 days. One day is too short if the manager is away, and waiting forever would block a new report.

The others, in short:

- **Who sees a draft:** the person who started it and the company's admins. Every member sees a published report.
- **An admin may approve their own report.**
- **After the 7 days** the report is marked expired.
- **An unknown error after the wait:** the draft's age decides. 7 days or more (with an hour's allowance) means expired, less means failed. Cloudflare's docs don't name the timeout error.
- **One unfinished report per person and year.** Per company would let a colleague's hidden draft block you.
- **1,000 orders a page and 20,000 a report,** to stay inside the free plan's 50 subrequests, counting each database connection as one to be safe.
- **`start_sales_report` isn't marked idempotent,** because once a report has ended, the same call makes a new one.
- **Two new free Neon projects,** because the old ones were at 10 of 10 branches and deleting one could break a step that is still being graded.

## Resources

All of them belong to step 13 only, so earlier steps keep working:

- Worker `learn-mcp-step-13` and Workflow `learn-mcp-step-13-generate-sales-report`
- Queues `learn-mcp-step-13-order-imports` and `learn-mcp-step-13-order-imports-dlq`
- D1 `learn-mcp-step-13-auth` (sign-in data) and KV `learn-mcp-step-13-settings` (settings cache)
- Neon projects `stockroom-2` (shared tier) and `stockroom-enterprise-2` (dedicated tier), each with a `step-13` branch
- One Hyperdrive config for each Neon database, both with caching off

## Why each step is safe to repeat

| Step | Why a second run changes nothing |
|---|---|
| `check-start` | The newest order's ID is saved on the report the first time and reused, so a retry covers the same orders |
| `load-page-N` | The same start, end and size pick the same orders, and it adds nothing to a counter |
| `compute-totals` | It is only arithmetic on saved results |
| `save-report` | It only changes a report that is still running |
| `publish` | It only changes a report that is waiting for approval, so the first approver and time stay |
| `mark-expired` | It only changes a report that is waiting for approval |
| `record-failure` | It only changes a report that hasn't ended |

Database steps are tried 5 more times, after 10, 20, 40, 80 and 160 seconds.

While a run waits for approval, nothing runs: it uses no CPU and holds no database connection. Cloudflare keeps the finished steps' results and wakes the run for the approval or the timeout.

## Tests

- **Full run on 28 December, before the report code was in it:** 308 of 311 tests passed. The 3 failures came from files that changed while it ran: `database-gaps` looked for the new `reports` table, which that run's database didn't have. It passed in the next run.
- **Targeted runs the same day:** every file passed, including the three new ones, `sales-report-workflow`, `sales-report-tools` and `sales-report-approval`.
- **Final full run (28 December 2026):** 37 files, 354 tests: 315 passed, 30 failed and 9 were skipped. 29 files passed. The laptop slept 5 times during the run and lost its connection to the database.
- **Rerun of the 8 failed files (29 December 2026):** with no code change, all 8 files passed (104 tests). So every test file has passed on this code, but not all in one run.
- **Retries** are proven by these tests, not live: a page that fails once, a publish step that fails once, and steps that keep failing.

## Tested in Claude and ChatGPT (28 Dec 2026)

Two companies, one for each app, each with the demo data. In both, a 2026 report was started, checked as a draft, approved and published.

| | Claude | ChatGPT |
|---|---|---|
| Orders | 169 | 169 |
| Revenue | 2,966,740 | 2,966,740 |
| End | published | published |

- The totals match the reviewed `sales_summary` query for each company.
- Every step of both runs worked on its first try.

## Tenant isolation

- Every run carries the company, user and request ID from the verified sign-in. No tool takes a company or user ID.
- Every step that uses data finds the company's own database with the step 7 router and works under row-level security.
- The tools look a report up in the caller's company in Neon first, and only then touch its run. Another company's run ID gets the same answer as a made-up one.
- The cross-tenant suite tries to read and approve another company's reports. Nothing leaked or changed.

## Authority at run time

- The run never carries a role. The starter's membership is checked at the start and before the draft is saved.
- The publish step reads both people's current roles right before it writes. The approver must still be an admin and the starter still a member, or the report ends as refused with the reason.
- If a role can't be read, the step retries. It never publishes on a guess.
- This is proven by tests (`test/sales-report-approval.test.ts`), not live: they demote the approver, remove the approver and remove the starter between approval and publish.

## Known gaps

- There is no tool to reject a draft. It has to be approved or left to expire, and until then its starter can't start another report for that year.
- The 7-day expiry hasn't been seen on the live service.
- A report near the 20,000-order limit hasn't been tried, and I haven't measured the CPU time of each step against the free plan's 10 ms.
- Roles are in D1 and reports in Neon, so a right lost in the instant between the check and the write isn't noticed.
- `compatibilityDate` is 2026-12-06, not the day the step was created, because the test runtime doesn't accept later dates yet.

## Practice

Practice: TODO

## Reflection

- What I learned: A Workflow saves each step, so a long job can continue after a crash and can wait for a person.
- What was hard, and how I got past it: The tests took a long time and I didn't know why. I asked, and learned that they use a real database far away. Now I run only the files that changed, and the full set once at the end.
- What I will learn next on my own: I will learn Tasks on my own.
