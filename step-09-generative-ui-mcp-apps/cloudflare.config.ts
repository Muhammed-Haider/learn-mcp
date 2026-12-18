import { bindings, defineConfig } from "cf/config";
// Imported as a module (not a path string) so the generated types know the
// Worker's exports: the tests call exports.default.fetch from cloudflare:workers.
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// Step 09: the step 08 multi-tenant sales server with search by meaning,
// copied to add React widgets through MCP Apps. Configured for the Cloudflare
// CLI (cf) and built with Cloudflare's Vite plugin (vite.config.ts). Every
// resource below is step 09's own, so step 08 keeps working while it is graded.
export default defineConfig({
	worker: {
		name: "learn-mcp-step-09",
		// This step was created on 2026-12-17 (UTC), but the Workers runtime the
		// tests run in (the workerd bundled with @cloudflare/vitest-plugin 1.10.2)
		// accepts dates only up to 2026-12-06, so this is the newest date both the
		// tests and cf accept. Node.js compatibility is on by default from
		// 2026-08-04, so no nodejs_compat flag is needed.
		compatibilityDate: "2026-12-06",
		entrypoint,
		observability: {
			enabled: true,
		},
		env: {
			// This Worker's public URL: Better Auth builds redirects, cookies and
			// the token issuer from it, and /mcp on it is the audience every access
			// token is minted for. .dev.vars overrides it with
			// http://localhost:8787 for `npm run dev`.
			BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-09.iamhaider072.workers.dev"),
			// .dev.vars locally; for the deployed Worker, run in your own terminal:
			//   npx cf workers secrets update BETTER_AUTH_SECRET
			BETTER_AUTH_SECRET: bindings.secret(),
			// Better Auth's users, sessions, companies and OAuth clients and
			// tokens. D1 is used only for auth data. Migrations live in
			// ./migrations and are applied with (remote unless --local):
			//   npx cf d1 migrations apply <database-id> --dir migrations --local
			AUTH_DB: bindings.d1({
				name: "learn-mcp-step-09-auth",
				id: "d827df74-be75-4674-b799-63692c470b32",
			}),
			// Neon through Hyperdrive, as the connector role (stockroom_app), on the
			// step-09 branch. Caching is off: Hyperdrive's cache keys on the SQL
			// text, and the company is set with set_config, not in the text, so a
			// cached answer for one company could be handed to another.
			// For `npm run dev`, CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE
			// in .env points straight at the step-09-dev branch instead.
			HYPERDRIVE: bindings.hyperdrive({
				id: "REPLACE-WITH-STEP-09-HYPERDRIVE-ID",
			}),
			// The enterprise tier (TENANCY.md): one company's own database, in the
			// stockroom-enterprise Neon project (branch step-09). The router refuses
			// the company if this binding is missing rather than fall back to the
			// shared database. Check both ids against `npx cf hyperdrive list`
			// after creating them: in step 07 a create command wrote the enterprise
			// id over HYPERDRIVE.
			HYPERDRIVE_DEDICATED_1: bindings.hyperdrive({
				id: "REPLACE-WITH-STEP-09-DEDICATED-HYPERDRIVE-ID",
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
				id: "bfcba8e587444094955431611932241c",
			}),
		},
	},
});
