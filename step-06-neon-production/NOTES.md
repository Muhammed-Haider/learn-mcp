# Step 06 notes

Live server: https://learn-mcp-step-06.iamhaider072.workers.dev/mcp

## Which check catches which bug

Step 06 tests three planted bugs (book lesson 19.12). Each one is caught by a different check:

| Planted bug | What would go wrong | Caught by | Why that check and not another |
| --- | --- | --- | --- |
| 1. A policy whose `WITH CHECK` is `true` | Company A can **write** an order into company B (reads are still filtered by `USING`) | The data matrix (`test/tenant-matrix.test.ts`), which tries to insert into another company. `test/database-gaps.test.ts` also reads each policy's `with_check` | Only a write attempt shows it, because every read still looks fine |
| 2. A query run outside `forTenant` | The company is never set, so row-level security shows **no rows**. The tool quietly answers "nothing" (it fails closed, so nothing leaks, but it's wrong) | The data matrix, which checks that each company **sees its own rows** as well as not seeing others' | A test that only looks for leaks would pass, because seeing nothing leaks nothing |
| 3. A tool query with no `org_id` in its `WHERE` | Nothing, while row-level security is on: Postgres still hides B's rows. But the query leaks the moment it runs as a role that bypasses RLS (Neon's owner) or a policy is dropped | The query check (`test/query-check.test.ts`), which reads every SQL text in `src/` and fails if one reads a business table without comparing `org_id` | The data matrix can't: it runs through row-level security, which hides the bug. The query check reads the code itself |

So row-level security is the safety net, the `org_id` filters are the first guard, and each layer has its own test.

## In my own words

Compiled from my own answers in the step 06 thread, lightly corrected.

1. Step 06 has its own Neon branch because step 05 is still live and being graded. Step 06's migrations would otherwise change step 05's database.
2. RLS on the database rows stops one company from seeing another's rows, even if a query forgets `WHERE org_id`.
3. A tool can be tricked by prompt injection, so the company id comes from the token only, never from a tool argument.
4. `set_config(..., true)` lasts only for the transaction. Without `true`, the next request on the same pooled connection would still have the last company set.
5. If the company isn't set, RLS returns nothing (it fails closed). A WITH CHECK of `true` is worse, because it lets one company write into another.

## Reflection

- What I learned: Hyperdrive, a limited database role and row-level security, and how a planted bug proves a test works.
- What was hard: editing `.env` in PowerShell without pasting secrets into chat, and slow Neon tests timing out. I got past them by using a helper command and giving the tests more time.
- What I will learn next on my own: multi-tenancy with dedicated databases (step 07).
