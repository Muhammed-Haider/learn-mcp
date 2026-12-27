# Step 12 notes: bulk order imports with Queues

Live server: https://learn-mcp-step-12.iamhaider72.workers.dev/mcp
Route: FDE Hackathon
Hours: 10 in total

## What I built and how to run it

- **`bulk_import_orders`** (`src/tools/bulk-import-orders.ts`): takes a CSV as text, checks its size and header, records the import in Neon, puts the rows on a queue in messages of up to 50, and returns an import ID right away.
- **The queue consumer** (`src/imports/consumer.ts`): turns each row into an order, or records why it couldn't.
- **The dead-letter consumer** (same file): when a message runs out of retries, it marks the unfinished rows as failed, so the import still finishes.
- **`get_import_status`** (`src/tools/get-import-status.ts`): shows rows saved, failed and waiting, with failures grouped by reason.
- **Migration `0013_imports.sql`**: the `imports` and `import_failed_rows` tables, and two columns on `orders` that say which import and row an order came from.

To run it: `npm install`, `npm run dev`, `npm run typecheck`, `npm test`, `npm run deploy`. Apply migrations with `npm run db:migrate:all`. Sample files are in `data/`. See the queue backlogs with `npx cf queues metrics get <queue-id>`.

## Resources

All of them belong to step 12 only, so earlier steps keep working:

- Worker `learn-mcp-step-12`, on the same second Cloudflare account as step 11
- Queues `learn-mcp-step-12-order-imports` and `learn-mcp-step-12-order-imports-dlq` (dead letters)
- D1 `learn-mcp-step-12-auth` (sign-in data) and KV `learn-mcp-step-12-settings` (settings cache)
- Neon branch `step-12` in the stockroom project (shared tier) and in the enterprise project (dedicated tier)
- Hyperdrive `learn-mcp-step-12` and `learn-mcp-step-12-dedicated-1`, both with caching off
- A separate empty Neon project, `stockroom-tests`, for the tests' temporary branches, because both main projects are at the free plan's 10 branches

## Decisions

- **Admins only.** One call can add up to 500 orders at prices the file sets.
- **One CSV row is one order for one product**, with the columns `order_date,customer,product,quantity,unit_price` in any order.
- **The price comes from the file**, not today's list price, because past orders were sold at the price of their day.
- **A bad row never blocks the good ones.** A wrong header or a file that is too big is refused as a whole. A bad value fails only its own row.
- **The same file twice is one import.** Sending it again returns the first import's ID. If queuing failed the first time, the same import continues.
- **Which errors retry:** anything that might work later, such as a database that is down, a timeout, or an unexpected error. The waits are 30, 60 and 120 seconds.
- **Which errors don't:** a bad row, a user who may no longer import, a message with the wrong shape, or an import that isn't theirs. The answer would be the same every time.
- **A repeated message can't create a second order.** The import ID and row number are unique together in `orders`, and each message is saved in one transaction.
- **The dead-letter consumer is more patient:** up to 10 retries over about 5 hours. It doesn't check the user's role, because it adds no business data and only records that rows weren't saved.
- **Failure reasons never repeat what was in the file**, because the model reads them and a cell could hold instructions.

## Tests

- I ran the full suite (`npm test`) on 27 December and it passed: 311 tests in 34 files.
- New files: `import-csv`, `bulk-import`, `import-consumer` and `import-status`.
- **Message size:** the largest file we accept makes a message of at most 121,007 bytes. Cloudflare's limit is 128 KB.
- **Two bugs planted on purpose, then removed:** skipping the role check failed the "removed" and "demoted" tests, and skipping the already-saved check failed the "same message twice" and "late copy" tests. Even then, the unique key stopped a duplicate order.

## Tested in Claude and ChatGPT (27 Dec 2026)

Two companies, one for each app, each with the demo data. Some rows were wrong on purpose.

| | Claude | ChatGPT |
|---|---|---|
| File | `data/sample-import.csv`, 12 rows | `data/sample-import-2.csv`, 5 rows |
| Saved | 8 (SO-0185 to SO-0192) | 3 (SO-0185 to SO-0187) |
| Failed | 4: row 4 (30 February), row 7 (unknown customer), row 9 (quantity 0), row 11 (comma in the price) | 2: row 3 (unknown product), row 5 (quantity 2.5) |
| Same file again | Same import ID, nothing added | Same import ID, nothing added |

- The rows in Neon match what both apps said. No row became two orders, and no import wrote into the other company.
- Both queues were empty afterwards (backlog 0).

## Tenant isolation

- Every queue message carries the company, user and request ID from the verified sign-in. No tool takes a company or user ID.
- The consumer finds the company's own database with the step 7 router, checks that the import belongs to that company and user, and writes under row-level security.
- `get_import_status` shows only imports the user started. A colleague's ID, another company's ID and a made-up ID all get the same answer.
- The cross-tenant suite sends messages that name the wrong company or another company's import. Nothing was written.

## Authority at run time

- The message says who started the import, but not their role. The consumer reads the current role right before it writes.
- If the user was removed or demoted, the import is marked refused with a reason. Orders saved before that stay.
- This is proven by tests (`test/import-consumer.test.ts`), not live: nobody was removed or demoted during the live imports.

## Known gaps

- An order with several products becomes several orders, one for each row.
- Sending a whole corrected file imports its good rows again, because it is a different file. `get_import_status` says to send only the fixed rows.
- If Neon is down for longer than the dead-letter retries, some rows stay unfinished. After 24 hours, sending the same file again continues the import.
- After order SO-9999, the next number was cut to SO-1000. This is fixed here, but steps 6 to 11 still have it.
- `compatibilityDate` is 2026-12-06, not the day the step was created (2026-12-26), because the test runtime doesn't accept later dates yet.

## When clients support file uploads

Today the CSV travels through the model's context, so it has to stay small. With MCP's File Uploads extension, `bulk_import_orders` would return a pre-signed upload address in Cloudflare R2, under an `org:<orgId>:` key. The app would send the file straight there, and the tool would then queue the import from R2. The file could be much bigger, and the model would never see its contents. The size, header and row checks would stay on the server.

## Practice

Practice: 1 B, 2 D, 3 A, 4 C, 5 D, 6 B, 7 C, 8 D, 9 C, 10 A, 11 B, 12 A, 13 B, 14 A, 15 C

## Reflection

### What I learned

I learned how a large amount of data can be sent to a server and how the server manages it, and what queues are used for.

### What was hard and how I got past it

At first I was confused about why we bind the queues in the Cloudflare config file. I asked, and understood that creating a queue isn't enough: it has to be bound to the Worker, so the Worker can send messages to it and receive them.

### What I will learn next on my own

I will learn about Workflows.
