# Step 07 notes

Live server: https://learn-mcp-step-07.iamhaider072.workers.dev/mcp

## What I built

- **Two tiers.** Most companies share the step-07 tables, kept apart by row-level security. An enterprise company gets its own Neon project (`stockroom-enterprise`) behind its own Hyperdrive (`HYPERDRIVE_DEDICATED_1`). The `tenants` table says which company uses which. Decision and comparison: [TENANCY.md](TENANCY.md).
- **One tenant context per request.** `src/tenant/resolve.ts` reads the company from the verified token, re-checks membership and role in D1, and looks up the tier. It then hands the tools a `TenantContext` and the right connection. No tool takes a company or user ID, and no tool knows its tier.
- **Logs and cursors.** Every log line is JSON with the company and request id first (`src/log.ts`), and a `list_orders` cursor only works for the company and person it was made for.
- **Company tools.** `list_my_companies`, `get_company_settings` and `update_company_settings` (admin only, cached in KV under `org:<orgId>:settings`), plus `invite_member` and `remove_member` (admin only).
- **Migrations for every tenant database.** `npm run db:migrate:all` migrates the shared database and each dedicated one.
- **Cross-tenant suite.** `test/tenancy/cross-tenant.test.ts` acts as company A and tries to reach company B (dedicated) through every tool, guessed IDs and URIs, KV keys, queries with no `WHERE`, a company switch and access after removal. All 17 attempts fail, and the full suite passes 170 of 170 (results in TENANCY.md).

## Tested live (10 Dec 2026)

| What | Result | Screenshot |
| --- | --- | --- |
| Company picker for a user in two companies, picked once each, with no loop | Works | `claude.png` |
| "Which company am I working in?" | Each connection names its own company and role | `claude2.png`, `claude6.png`, `chatgpt2.png` |
| List orders | Only the company's own orders | `claude3.png` |
| Change settings as an admin | Saved | `claude4.png` |
| Invite a member | Link returned (Stockroom sends no email) | `claude5.png` |
| Change settings as a member | Refused, nothing changed | `claude7.png` |
| Change settings as an admin in the other company | Accepted (asks for the first-time values) | `chatgpt3.png` |
| Order SO-0185 created in the shared company | Saved there only | `chatgpt4.png` |
| SO-0185 asked for from the dedicated company | Not found (this screenshot was taken just before SO-0185 existed; the database check below is the proof) | `chatgpt.png` |

**Which database each company reached.** I checked the database counts in Neon. The shared company has 185 orders (with SO-0185) in the step-07 branch. The dedicated company has 0 there and 184 in `stockroom-enterprise`, with its PKR settings. `npx wrangler tail learn-mcp-step-07 --search tenant_routed` shows each request's tier and binding.

## In my own words

Compiled from my own answers in the step 07 thread, lightly corrected.

1. The company always comes from the token, never from a tool argument, because a tool argument can be tricked into saying anything (prompt injection).
2. A background job's envelope carries no role. The handler doesn't trust an old role, so it reads the person's current role again right before it acts.
3. KV keys start with `org:<orgId>:` to scope the data to one company. One company's cached settings can then never be read under another company's key.
4. Small companies share tables with row-level security. A big client gets its own database, and the tools don't know which one they're using: the router picks it per request.
5. Deploying taught me to check the config. Wrangler wrote the new enterprise Hyperdrive id over the shared one, which would have sent every shared company to the enterprise database.

## Reflection

- What I learned: how one server serves many companies, with shared tables and row-level security for most and a dedicated database for an enterprise client, and how a cross-tenant test suite proves that one company can't reach another.
- What was hard: the invitation flow (the email had to be verified first) and Wrangler changing my config by itself. I got past them by reading the error, verifying the email by hand, and checking `wrangler hyperdrive list` against `wrangler.jsonc`.
- What I will learn next on my own: search by meaning with pgvector (step 08), keeping it inside the same tenant rules.
