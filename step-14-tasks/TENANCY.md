# TENANCY.md: how Stockroom keeps companies apart

Decision record for step 07. Written 10 Dec 2026, before any step 07 code changes.

## The ask

Stockroom serves many small distributors on a shared plan, and one large retailer that wants its own database (and later its own sign-in). One deployment, `learn-mcp-step-07`, must serve all of them, and a leak between two companies would end the business.

## Three ways to keep company data apart

| | Shared schema + RLS (pool) | Schema per company (bridge) | Database per company (silo) |
| --- | --- | --- | --- |
| **What it is** | One set of tables. Every row has `org_id`, and row-level security shows a transaction only its company's rows | One database, one schema per company. The connection's `search_path` picks the company | Its own database. On Neon, best as its own project, with its own compute |
| **Isolation** | Logical. A query that forgets `WHERE org_id` still sees only its own company, because Postgres enforces the policy | Weaker than it looks. A forgotten or wrong `search_path` reads whatever schema it points at, with no policy behind it | Strongest. The connection can't reach another company's data at all |
| **Cost** | Lowest. A new company is a few rows | No saving over databases (Neon), and thousands of schemas strain the catalog | A database and compute per company. On Neon, idle projects scale to zero, so it costs little until used. Free plan: 100 projects, 1 GB each |
| **Migrations** | Run once | Run once per schema, so drift is possible | Run once per database. Needs a script that loops over every tenant database and stops on the first failure |
| **Noisy neighbours** | Shared compute: one company's heavy report slows the rest. Limit per company (step 11) | Shared compute, same problem | Own compute (Neon project): one company's spike doesn't touch the others |
| **Backups and restore** | Whole-database restore only. Restoring one company means restoring everyone or a careful partial copy | Restore one schema by copy, awkward with point-in-time restore | Restore one company alone (Neon point-in-time restore per project) without touching the others |
| **Export and deletion** | Export as the connector role with one company set. Delete by `org_id`, then check every table has zero rows | Copy or drop one schema | Copy or drop one database or project |
| **Compliance** | Data sits with everyone else's, one region | Same database, one region | Own region, own retention, own keys: what a contract can demand |
| **Connections** | One Hyperdrive config | One config, `search_path` per transaction | One Hyperdrive config per database |

Neon's guide recommends against schema-per-tenant for SaaS, and the book (19.7) says: start every company in shared tables, and move a company out only for a reason you can write down.

## Decision

1. **Shared tier (default, every new company): shared schema with row-level security.** This is what step 06 built: `org_id` in every key, RLS forced on every business table, the company set per transaction by `setTenant()`, and a connector role (`stockroom_app`) with no `BYPASSRLS`.
2. **Enterprise tier (a company with a written reason, here the retailer's compliance clause): a dedicated Neon database**, in its own Neon project, reached through its own Hyperdrive config. Reasons: own compute (no noisy neighbours), restore of that company alone, and a region the contract can name. A second project also doesn't use up the 10-branch limit of the main project.
3. **Same code and same migrations for both tiers.** The dedicated database gets the same numbered migrations, the same `stockroom_app` role and RLS turned on too. Its one company is still set per transaction. If a connection were ever pointed at the wrong database, RLS would still show nothing.
4. **Schema per company: not used.** It has the risks of the shared model without its safety net, and none of the benefits of a real database.
5. **Rejected: a separate Worker per customer.** It would mean many deploys, many secrets and code that drifts apart.

Moving a company between tiers is a deliberate admin action: copy its rows as the owner, check the counts, change its tier, delete the old rows and confirm zero remain. It is not built in this step.

## Where the server touches company data today, and how each gets the tenant context

Today, `protectMcp` builds a `Caller { userId, orgId, role }`. `orgId` comes from the token's `tenant` claim, and `role` from D1's `member` table **on every request**. A removed member already gets 403 on the next call, since step 04. Step 07 turns this into one tenant module and adds `tier` and `requestId`.

| # | Where | Touches | Today | Plan |
| --- | --- | --- | --- | --- |
| 1 | `src/auth/protect-mcp.ts` + `caller.ts` | token, D1 `member` | Caller from token + role lookup | `src/tenant/` resolves `TenantContext { orgId, userId, role, tier, requestId }` once per request: membership and role from D1, tier from the tenants table. No member gives 403. A dedicated company whose binding is missing gives 503, never a fallback to shared |
| 2 | `src/server.ts` | Neon | `forTenant(env.HYPERDRIVE, orgId)` | `dbFor(ctx)` from the tenant router: `HYPERDRIVE` for shared, the company's own binding for enterprise. Tools still get a `Db` and don't know the tier |
| 3 | `describe_schema` | Neon counts | `db` + `caller.orgId` | ctx. Counts stay inside the company's transaction |
| 4 | `answer_business_question` | Neon | `db` + `$1 = caller.orgId` | ctx. Keeps `org_id = $1` as well as RLS (two locks) |
| 5 | `get_sales_summary` | Neon | same | ctx |
| 6 | `list_orders` | Neon + cursor | cursor holds only `{date, id}` | Built: ctx, plus the cursor carries a tag (a hash of company and user, never the IDs) and is refused if the tag doesn't match the caller (book 18.12 rule 4) |
| 7 | `create_order` | Neon write | write txn, per-org advisory lock, identical not-found messages | ctx. The lock key is `'order-numbers:' || org_id`, inside the company's own database and transaction |
| 8 | `compare_designs` | Neon + `staging.flat_sales` | staging is the shared demo import, with no `org_id` | ctx for the normalized side. Staging is sample data, not company data, and is written down as the one shared table. The same migration creates it in the dedicated database |
| 9 | `list_company_members` | D1 `member`/`user` | `WHERE organizationId = caller.orgId`, admin only | ctx (role from this request) |
| 10 | Resources and prompts | none | removed in step 05 | Any new one takes ctx. No URI or argument may name a company |
| 11 | Workers KV | settings cache (prompt 5) | `SETTINGS_CACHE`, key `tenantKey(ctx, "settings")` = `org:<orgId>:settings`, 5-minute expiry, deleted after each update commits | Built |
| 12 | Company settings | `company_settings` (migration 0008) | RLS forced, one row per company, no shared default: a company without a row is told it has none. Lives with the company's data, so a dedicated company's settings are in its own database | Built |
| 13 | Logs (`console.error` in `client.ts`, `errors.ts`, `list-company-members.ts`) | errors | no company or request id, and `client.ts` and `list_company_members` log the raw error object | Built: `src/log.ts` is the one place log lines are shaped. Every line is JSON with `org_id` first and `request_id`: `tenant_routed` per request (tier and binding), `tool_failed` per failure (tool and `logSafe(error)`). Never arguments, rows, SQL, tokens or connection strings |
| 14 | Scripts (`db:migrate`, `db:seed`, `db:app-password`) | Neon as owner | one database at a time | `db:migrate:all` runs migrations on the shared database and then every dedicated one, and stops on the first failure. Seed keeps `setTenant()` per company |
| 15 | Hyperdrive | both configs | shared config, caching off | The dedicated config also has caching off (the cache keys on SQL text, not the company) |
| 16 | Background work (steps 12 to 15): bulk imports on the `learn-mcp-step-14-order-imports` queue | `imports`, `import_failed_rows` and `orders` (migration 0013) | n/a | Every message carries `TenantEnvelope { orgId, userId, requestId }` from the verified token, and no role. The consumer (`src/imports/consumer.ts`) finds the company's database with the step 7 router, needs the import to belong to that company and user, reads the user's current role in D1 right before it writes, and writes through `forTenant`. If the user was removed or demoted, the import is refused and nothing more is saved. The dead-letter consumer makes the same company and owner checks and only records rows as not saved. `get_import_status` shows a person only the imports they started in this company; any other ID gets one and the same answer. Tests: `test/import-consumer.test.ts`, `test/import-status.test.ts`, `test/tenancy/cross-tenant.test.ts` |
| 17 | Durable Objects (step 11): `UserState`, the draft order and the write limit | one object per company and user | n/a | Built: `src/state/for-user.ts` is the only place that opens one, by `tenantObjectName(ctx)` = `org:<orgId>:user:<userId>`. It takes only the tenant context, and no tool takes a user, company or draft id. The order a draft becomes is written to Neon under the company's row-level security, and is unique per `(org_id, draft_id)` (migration 0012). The write limit (20 a minute) is counted in the same object, so each user has a separate count in each company |
| 18 | Workflows (step 13): the `generate_sales_report` run | `reports` (migration 0014), `orders` and `order_items` | n/a | Built: a run gets only `TenantEnvelope { orgId, userId, requestId }`, the year and its report ID, and no role. Every step (`src/reports/steps.ts`) finds the company's database again with the step 7 router and needs the report to belong to that company and user. The starter's membership is read in D1 when the run starts and again right before the draft is saved; if they were removed, the report is refused. The run then waits up to 7 days for an admin's approval. The approval event only names the approver: the publish step reads both people's current roles in D1 right before the write, and refuses the report unless the approver is an admin and the starter a member at that moment. Cloudflare's storage holds only totals and IDs between steps, never orders or names. `start_sales_report` records the report under the caller's own company and user, `approve_report` is for admins and finds the report in their own company first, and `get_report_status` asks Neon first and the Workflow only about a report found there: people see their own reports and published ones, admins all of their company's, and any other ID gets one and the same answer. Since migration 0015 a run over more than 12 months first waits up to 24 hours for its starter's "yes". The answer is read from Neon, never from the event, and the starter's membership is read in D1 right then: if they were removed while it waited, the report is cancelled with that reason, whatever they answered. Tests: `test/sales-report-tools.test.ts`, `test/sales-report-approval.test.ts`, `test/sales-report-workflow.test.ts`, `test/tenancy/cross-tenant.test.ts` |
| 19 | MCP Tasks (step 14): `generate_sales_report` as a task | `reports`, no new table | n/a | Built: a task is a row in `reports`, and task ID = report ID = Workflow instance ID, so nothing is kept in memory. `src/tasks/report-tasks.ts` is built per request with the verified company and user. `tasks/get`, `tasks/update` and `tasks/cancel` first look the ID up in Neon under row-level security with `org_id` and `started_by` from the token, and only then ask Cloudflare about the run. A made-up ID, a malformed one, another company's and a colleague's (for an admin too) all get the same "Task not found". The SDK's default owner, OAuth client and user, is replaced by company and user, because one person can be in two companies. Membership is checked on every request, so a removed member loses their tasks at once. `tasks/update` saves an answer only on the caller's own waiting report (`started_by` is in the UPDATE too), and the first answer wins. `tasks/cancel` marks the report cancelled in Neon first and then terminates the Workflow instance, so a late step can't bring it back; it never touches a report that waits for an admin's approval. Tests: `test/sales-report-tasks.test.ts`, `test/sales-report-control.test.ts`, `test/tenancy/cross-tenant.test.ts` |

Rules that hold for every row above: the company comes only from the verified token; no tool, resource or prompt takes an `org_id` or `user_id`; a token speaks for one company for its whole life, and switching means reconnecting.

## How the router works (built in prompt 4)

- **`tenants` table** (migration 0007) in the shared database: `org_id`, `tier` (`shared` or `dedicated`), `db_binding` (a Hyperdrive binding such as `HYPERDRIVE_DEDICATED_1`). RLS forced. The connector may read only its own row, and may add a row only for its own company and only as `shared`. It has no UPDATE or DELETE, so no request can move a company.
- **First call registers a company as shared.** An enterprise company must therefore be registered as dedicated (`npm run db:tenant -- <org> dedicated HYPERDRIVE_DEDICATED_1`) **before** its first call. The script refuses a company that already has rows in the shared tables, because moving data isn't built.
- **One lookup per request** (one extra Neon round trip). Prompt 5's KV cache can hold it.
- **`server.ts` is the only file that sees the connection string.** Tools get a `Db` and can't tell the tier. A test fails if a tool's source mentions `tier`, `HYPERDRIVE` or `connectionString`.
- **Same migrations everywhere.** `npm run db:migrate:all` migrates the shared database, then every dedicated one, both those the tenants table names and those set in `.env`, and stops at the first failure. The tenants table also exists, unused, in each dedicated database.
- **The dedicated database** is the `stockroom-enterprise-2` Neon project (branch `step-14`, for the deployed server and `npm run dev`), with its own `stockroom_app` role and password.

## Companies, members and invitations (built in prompt 5)

- **`list_my_companies`** lists the user's companies and marks the one this connection works in. It switches nothing: a token speaks for one company for its whole life, and the reply tells the user to reconnect and pick another company.
- **`invite_member` and `remove_member`** are for admins only. They check `ctx.role` (read on this request) and write through Better Auth's database adapter, always for `ctx.orgId`. A person is named by email, never by an ID. A removed member's next call gets 403, because membership is read on every request.
- **Settings in KV** are cached under the company's own key. KV is eventually consistent, so another Cloudflare location may serve the old settings for up to about a minute after an update. The 5-minute expiry bounds any stale copy.

### The invitation limit: no email, so only verified addresses can accept

Stockroom sends no email. So `invite_member` returns a link that the admin passes on, and sign-up never verifies an address. That leaves a gap: anyone could sign up with the invitee's email address and take their seat.

So an invitation is accepted only by a **signed-in user whose email is verified and matches the invitation**. Better Auth enforces this on its accept endpoint (`requireEmailVerificationOnInvitation: true`), and the accept page explains it.

**Today, nobody's email is verified by Stockroom itself.** Until an email service (or a company's own SSO, step 07 prompt 6) can verify addresses, an operator has to mark an address verified by hand before its owner can accept:
`npx wrangler d1 execute learn-mcp-step-07-auth --remote --command "UPDATE user SET emailVerified = 1 WHERE email = '<address>'"`
Do this only after confirming the person controls the address.

## Known limits (accepted for now)

- **Timing:** a query's duration could hint at another company's size. Accepted at this scale (book 19.10).
- **D1 is shared** by every company. It holds auth data only, and every query is filtered by the token's company.
- **Removal of the enterprise company's data** is a project delete, done by hand. There is no tool for it.

## Cross-tenant test results

`test/tenancy/cross-tenant.test.ts` runs with `npm test` (or on its own with `npx vitest run test/tenancy`). It sets up two companies: **A** on the shared tier (shared tables, row-level security) and **B** on the dedicated tier (its own database behind `HYPERDRIVE_DEDICATED_1`). B gets demo data plus a secret customer ("Zeta Secret Traders", Gwadar), an order for it and its own settings (AED, threshold 987654). Every test acts as A and tries to reach B. A reply fails the test if it contains any of B's secrets: the customer, its email or city, B's settings, B's company ID or B's admin's email (unless A typed it).

| Attack (as company A) | What the test does | Result |
| --- | --- | --- |
| Every tool | Calls every tool the server lists with the arguments A could try (B's customer, product filters, B's admin's email); a check fails if a new tool has no attack | Blocked: no secret of B in any reply |
| Order for B's customer | `create_order` naming B's customer | Blocked: the same error, word for word, as for a customer that doesn't exist |
| Writes reaching B | After A's `update_company_settings`, `invite_member`, `remove_member`, `create_order` | Blocked: B's settings, members, invitations and orders unchanged |
| Membership probe | `remove_member` with B's admin's email | Blocked: same answer as for an email nobody uses |
| Guessed order IDs and cursors | A `list_orders` cursor forged from B's real order; B's own real cursor replayed by A; B's order ID queried on A's connection | Blocked: both cursors refused, nothing found |
| Resource and prompt URIs | `resources/list`, `prompts/list`, then guessed `note://` and `stockroom://.../orders/...` URIs | Blocked: lists are empty, guessed URIs refused |
| KV keys | B's settings cached under `org:<B>:settings`, A reads settings | Blocked: A gets only `org:<A>:settings` |
| WHERE clause removed | `SELECT count(*)` with no WHERE on 7 tables through A's connection | Blocked by RLS: only A's rows counted |
| Routed to B's database by mistake | The same queries on B's dedicated database with A as the tenant | Blocked by RLS: 0 rows |
| Writing a row for B | `INSERT INTO orders` naming B's company, as the connector | Blocked: row-level security error |
| Switching company | Make B active in A's session; connect an AI app for B; edit `tenant` in A's token; send `org_id` as a tool argument | Blocked: 403, connection refused, 401 (bad signature), argument ignored |
| Access after removal | A member connects, the admin removes them, the same token calls again, then refreshes | Blocked: next call 403, refresh refused |

Run on 10 Dec 2026: 17 of 17 cross-tenant tests pass, and the full suite is 170 of 170, in the sandbox on local Postgres. Every attempt failed, as it should.

**Live check on the deployed server (10 Dec 2026).** Order SO-0185, created in the shared company through ChatGPT, is in the step-07 branch only; asked for from the dedicated company it is not found. The dedicated company's 184 orders and settings are only in `stockroom-enterprise`. Screenshots and details are in NOTES.md.
