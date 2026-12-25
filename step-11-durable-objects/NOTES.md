# Step 11 notes: per-user state with Durable Objects

Live server: https://learn-mcp-step-11.iamhaider72.workers.dev/mcp
Route: FDE Hackathon
Hours: in class ___ · at home ___ · total ___

## What I built and how to run it

- **`UserState`, a Durable Object** (`src/state/user-state.ts`): one object per user in each company. It holds the user's draft order and the times of their recent write calls. `/mcp` itself stays stateless (`createMcpHandler`).
- **Four draft tools** (`src/tools/draft.ts`): `add_to_draft`, `view_draft`, `clear_draft` and `submit_draft` build an order over several messages. `submit_draft` saves it with the same code as `create_order`, moved to `src/sales/record-order.ts`.
- **A write limit** (`src/tools/write-limit.ts`): at most 20 write-tool calls per user in any 60 seconds, checked on the first line of all nine tools that change something. The error says how many seconds to wait.
- **An alarm** that clears a draft left untouched for 24 hours.
- **Migration `0012_order_draft_id.sql`**: orders remember the draft they came from, unique per company.

To run it: `npm install`, `npm run dev`, `npm run typecheck`, `npm test`, `npm run deploy`. Apply migrations with `npm run db:migrate:all`. Watch the live log with `npx cf observability tail --worker learn-mcp-step-11`.

## Resources

All of them belong to step 11 only, so step 10 and earlier keep working:

- **A second Cloudflare account** (`iamhaider72.workers.dev`), because the first had no room for two more Hyperdrive configs on the free plan. The account ID is pinned in `cloudflare.config.ts`.
- Worker `learn-mcp-step-11`, with the Durable Object namespace `learn-mcp-step-11_UserState` (SQLite storage)
- D1 `learn-mcp-step-11-auth` (sign-in data)
- KV `learn-mcp-step-11-settings` (settings and playbook cache)
- Neon branch `step-11` in the stockroom project (shared tier) and in the enterprise project (dedicated tier)
- Hyperdrive `learn-mcp-step-11` and `learn-mcp-step-11-dedicated-1`, both with caching off

## Decisions

- **The object's name comes from the verified sign-in**, `org:<orgId>:user:<userId>`, through one helper (`src/state/for-user.ts`). No tool takes a user, company or draft ID, so the model can't ask for someone else's object.
- **A draft becomes one order, even if something fails halfway.** Submitting freezes the draft, saves the order in Neon with the draft's ID, and only then clears the draft. If the answer is lost, the draft stays frozen, and calling `submit_draft` again returns the order already saved.
- **Prices are never kept in the draft.** They are read from Neon when it is viewed or submitted.
- **The limit counts any 60 seconds**, not each clock minute, which would let 40 calls through around the change of minute. Refused calls aren't counted, so retrying early doesn't make the wait longer.
- **Calls are counted before the role check**, so calls that will be refused anyway can't be repeated for free.
- **If the count can't be checked, the write is refused.**
- **One alarm, and it belongs to the draft.** Every change or submit moves it to 24 hours later; clearing or submitting removes it. It checks the draft's age when it runs, because Cloudflare may run an alarm more than once.

## Tests

- **All 260 tests in 30 files have passed on the finished code, but not in one clean run.** The full run on 25 December passed 25 files, and 5 failed: `db`, `order-tools`, `search`, `draft-tools` and `cross-tenant`. All 5 passed when run again after the changes below.
- **Why they failed:** every failure in that run was a timeout. My traffic goes through a VPN (Cloudflare WARP), so opening one connection to Neon takes about 2 seconds, and took 7 to 9 in slow spells. A tool call opens two. The longest test needs about 90 seconds even on a good day, and its limit was 60.
- **What changed:** only the test settings. The time limits are longer, and two test files run at once instead of four (`vitest.config.ts`). Longer limits alone weren't enough: three orders placed at once waited for each other past the server's 5-second query limit, and one connection dropped. No test was removed or made easier to pass.
- New files: `user-state`, `draft-tools`, `rate-limit` and `draft-expiry`.
- **Truly simultaneous calls:** "lets exactly 20 of 25 simultaneous calls through" in `test/rate-limit.test.ts`.
- **A new write tool can't skip the limit:** a test lists every tool that isn't read-only and checks that each one is refused at the limit.
- **Two bugs planted on purpose, then removed:** leaving the company out of the object's name failed the isolation test, and making the alarm too patient failed 4 of its 8 tests.

## Tested in Claude and ChatGPT (25 Dec 2026)

Company A (Claude) and company B (ChatGPT), each with the demo data.

| | Claude | ChatGPT |
|---|---|---|
| Draft over several messages, then submitted | SO-0185, Ayesha Traders, 40,500 | SO-0185, Bilal Electronics, 16,100 |
| Orders saved in Neon from the draft | 1 | 1 |
| Rate limit | 40 calls in one chat: 20 worked, 20 refused | 36 calls over two chats: 20 worked, 13 refused, then 3 worked |

- **Claude** was asked for parallel calls, but they reached the server one after another, about 1.3 seconds apart. That was still fast enough to reach the limit.
- **ChatGPT couldn't reach the limit from one chat.** Its own error, "Code Mode exceeded the maximum number of tool calls", stopped it after 20 calls. It was also too slow, at about 4 seconds a call. Two chats at once worked, because they share one count.
- The last 3 ChatGPT calls worked because the oldest calls were by then more than a minute old.
- ChatGPT shows our error inside its own `INVALID_ARGUMENT` message.

## Tenant isolation

- Every Durable Object is named from the verified company and user, never from tool input. Tests show that the same user in two companies, and two users in one company, never share a draft or a write count.
- The cross-tenant suite attacks all four draft tools as company A, using B's customer and product names. Nothing of B's leaked, and B's own draft was unchanged.
- An order made from a draft is saved under the company's row-level security, like any other order.
- An expired draft logs its age and the object's ID, never a customer or product name.

## Known gaps

- One product can't be taken out of a draft. The user clears the draft and adds the rest again.
- `compatibilityDate` is 2026-12-06, not the day the step was created (2026-12-23), because the test runtime doesn't accept later dates yet.

## Practice

Practice: ___

## Reflection

### What I learned

A Durable Object holds one user's state between requests. Each user in each company gets their own object, so their draft order and their write count stay separate from everyone else's.

### What was hard and how I got past it

The hard part was understanding why we need Durable Objects when we already use other databases. I got past it by asking what the live tests would show without them. Neon keeps the finished orders. The Durable Object keeps the small, changing state, and it handles one user's calls in order, so exactly 20 of 25 simultaneous calls got through.

### What I will learn next on my own

I will learn Queues, by reading the Cloudflare Queues docs and then building step 12.
