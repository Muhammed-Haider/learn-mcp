import { bindings, defineConfig, exports } from "cf/config";
// Imported as a module (not a path string) so the generated types know the
// Worker's exports: the tests call exports.default.fetch from cloudflare:workers.
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// Step 11: the step 10 multi-tenant sales server with Skills over MCP, copied
// to add per-user state with Durable Objects. Configured for the Cloudflare CLI
// (cf) and built with Cloudflare's Vite plugin (vite.config.ts). Every resource
// below is step 11's own, so step 10 keeps working while it is graded.
// This step lives on a second Cloudflare account, because the first one has no
// room for two more Hyperdrive configs on the free plan (10 per account).
export default defineConfig({
	// The second account. Pinned so a command run with the first account's sign-in
	// fails instead of deploying step 11 to the wrong place.
	accountId: "4f2208b8a54f2db01a1af8edb586365a",
	worker: {
		name: "learn-mcp-step-11",
		// This step was created on 2026-12-23 (UTC), but the Workers runtime the
		// tests run in (the workerd bundled with @cloudflare/vitest-plugin 1.10.2)
		// accepts dates only up to 2026-12-06, so this is the newest date both the
		// tests and cf accept. Node.js compatibility is on by default from
		// 2026-08-04, so no nodejs_compat flag is needed.
		compatibilityDate: "2026-12-06",
		entrypoint,
		// Tells Cloudflare to create storage for the class src/index.ts exports.
		// "sqlite" is the storage kind for every new class, and the only one on
		// the free plan.
		exports: {
			UserState: exports.durableObject({ storage: "sqlite" }),
		},
		observability: {
			enabled: true,
		},
		env: {
			// This Worker's public URL: Better Auth builds redirects, cookies and
			// the token issuer from it, and /mcp on it is the audience every access
			// token is minted for. .dev.vars overrides it with
			// http://localhost:8787 for `npm run dev`.
			BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-11.iamhaider72.workers.dev"),
			// .dev.vars locally; for the deployed Worker, run in your own terminal:
			//   npx cf workers secrets update BETTER_AUTH_SECRET
			BETTER_AUTH_SECRET: bindings.secret(),
			// Better Auth's users, sessions, companies and OAuth clients and
			// tokens. D1 is used only for auth data. Migrations live in
			// ./migrations and are applied with (remote unless --local):
			//   npx cf d1 migrations apply <database-id> --dir migrations --local
			AUTH_DB: bindings.d1({
				name: "learn-mcp-step-11-auth",
				id: "84e9c5f9-b775-4f97-bf5c-97e9997df452",
			}),
			// Neon through Hyperdrive, as the connector role (stockroom_app), on the
			// step-11 branch. Caching is off: Hyperdrive's cache keys on the SQL
			// text, and the company is set with set_config, not in the text, so a
			// cached answer for one company could be handed to another.
			// For `npm run dev`, CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE
			// in .env points straight at the step-11 branch instead (there is no
			// step-11-dev branch: the free plan allows 10 branches a project).
			HYPERDRIVE: bindings.hyperdrive({
				id: "ed319c485ccf4590986e890283511200",
			}),
			// The enterprise tier (TENANCY.md): one company's own database, in the
			// stockroom-enterprise Neon project (branch step-11). The router refuses
			// the company if this binding is missing rather than fall back to the
			// shared database. Check both ids against `npx cf hyperdrive list`
			// after creating them: in step 07 a create command wrote the enterprise
			// id over HYPERDRIVE.
			HYPERDRIVE_DEDICATED_1: bindings.hyperdrive({
				id: "6772704155944b30afbe58220fa0a632",
			}),
			// Each company's settings, cached for five minutes under
			// org:<orgId>:settings. A cache only: the settings live in Neon.
			// Workers AI, for embeddings with bge-m3 (src/search/embed.ts). Search
			// by meaning embeds each question here; `npm run embed` uses the REST
			// API from your computer instead.
			AI: bindings.ai(),
			// "workers-ai" uses the real model; the tests set it to "test" for the
			// deterministic test embedder, so they need no network.
			EMBEDDINGS: bindings.text("workers-ai"),
			SETTINGS_CACHE: bindings.kv({
				id: "82f2e9c71d0d4859842aa50994d74133",
			}),
			// Each signed-in user's own state (src/state/): this Worker's UserState
			// class, one object per company and user.
			USER_STATE: bindings.durableObject({
				worker: "learn-mcp-step-11",
				exportName: "UserState",
			}),
		},
	},
});
