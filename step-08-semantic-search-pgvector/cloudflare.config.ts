import { bindings, defineConfig } from "cf/config";
// Imported as a module (not a path string) so the generated types know the
// Worker's exports: the tests call exports.default.fetch from cloudflare:workers.
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// Step 08: the step 07 multi-tenant sales server, copied to add search by
// meaning with pgvector. Configured for the Cloudflare CLI (cf) and built with
// Cloudflare's Vite plugin (vite.config.ts). Every resource below is step 08's
// own, so step 07 keeps working while it is graded.
export default defineConfig({
	worker: {
		name: "learn-mcp-step-08",
		// The step was created on 2026-12-11 (UTC), but the Workers runtime the
		// tests run in (the workerd bundled with @cloudflare/vitest-plugin 1.10.2)
		// accepts dates only up to 2026-12-06, and cf's own runtime up to
		// 2026-12-08, so this is the newest date both accept. Node.js compatibility
		// is on by default from 2026-08-04, so no nodejs_compat flag is needed.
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
			BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-08.iamhaider072.workers.dev"),
			// .dev.vars locally; for the deployed Worker, run in your own terminal:
			//   npx cf workers secrets update BETTER_AUTH_SECRET
			BETTER_AUTH_SECRET: bindings.secret(),
			// Better Auth's users, sessions, companies and OAuth clients and
			// tokens. D1 is used only for auth data. Migrations live in
			// ./migrations and are applied with (remote unless --local):
			//   npx cf d1 migrations apply <database-id> --dir migrations --local
			AUTH_DB: bindings.d1({
				name: "learn-mcp-step-08-auth",
				id: "2caa81e5-7bff-45a2-9e93-22606352ff57",
			}),
			// Neon through Hyperdrive, as the connector role (stockroom_app), on the
			// step-08 branch. Caching is off: Hyperdrive's cache keys on the SQL
			// text, and the company is set with set_config, not in the text, so a
			// cached answer for one company could be handed to another.
			// For `npm run dev`, CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE
			// in .env points straight at the step-08-dev branch instead.
			HYPERDRIVE: bindings.hyperdrive({
				id: "5eb6d9cc5bab4325aa352321b25c6cbc",
			}),
			// The enterprise tier (TENANCY.md): one company's own database, in the
			// stockroom-enterprise Neon project (branch step-08). The router refuses
			// the company if this binding is missing rather than fall back to the
			// shared database. Check both ids against `npx cf hyperdrive list`
			// after creating them: in step 07 a create command wrote the enterprise
			// id over HYPERDRIVE.
			HYPERDRIVE_DEDICATED_1: bindings.hyperdrive({
				id: "58593a4f9e514ea6b5174dc9c911d16b",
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
				id: "7550508165354d3483dfab144e76151a",
			}),
		},
	},
});
