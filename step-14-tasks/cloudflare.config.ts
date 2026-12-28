import { bindings, defineConfig, exports, triggers } from "cf/config";
// Imported as a module (not a path string) so the generated types know the
// Worker's exports: the tests call exports.default.fetch from cloudflare:workers.
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };
import type { OrderImportMessage } from "./src/imports/message.ts";

// Step 14: the step 13 multi-tenant sales server with its sales report Workflow,
// copied to offer long jobs through the MCP Tasks extension. Configured for the
// Cloudflare CLI (cf) and built with Cloudflare's Vite plugin (vite.config.ts).
// Every resource below is step 14's own, so step 13 keeps working while it is graded.
// Like steps 11 to 13, this step lives on a second Cloudflare account, because the first
// one has no room for more Hyperdrive configs on the free plan (10 per account).
export default defineConfig({
	// The second account. Pinned so a command run with the first account's sign-in
	// fails instead of deploying step 14 to the wrong place.
	accountId: "4f2208b8a54f2db01a1af8edb586365a",
	worker: {
		name: "learn-mcp-step-14",
		// This step was created on 2026-12-28 (UTC), but the Workers runtime the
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
			// The sales report, as a durable job (src/reports/workflow.ts). The
			// step number is in the name because Workflow names are unique in an
			// account: a later step with the same name would take this one over.
			GenerateSalesReport: exports.workflow({ name: "learn-mcp-step-14-generate-sales-report" }),
		},
		observability: {
			enabled: true,
		},
		env: {
			// This Worker's public URL: Better Auth builds redirects, cookies and
			// the token issuer from it, and /mcp on it is the audience every access
			// token is minted for. .dev.vars overrides it with
			// http://localhost:8787 for `npm run dev`.
			BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-14.iamhaider72.workers.dev"),
			// .dev.vars locally; for the deployed Worker, run in your own terminal:
			//   npx cf workers secrets update BETTER_AUTH_SECRET
			BETTER_AUTH_SECRET: bindings.secret(),
			// Better Auth's users, sessions, companies and OAuth clients and
			// tokens. D1 is used only for auth data. Migrations live in
			// ./migrations and are applied with (remote unless --local):
			//   npx cf d1 migrations apply <database-id> --dir migrations --local
			AUTH_DB: bindings.d1({
				name: "learn-mcp-step-14-auth",
				id: "5de24267-d75d-481a-8f79-455ac3bbc2c2",
			}),
			// Neon through Hyperdrive, as the connector role (stockroom_app), on the
			// step-14 branch of the stockroom-2 project. Caching is off: Hyperdrive's cache keys on the SQL
			// text, and the company is set with set_config, not in the text, so a
			// cached answer for one company could be handed to another.
			// For `npm run dev`, CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE
			// in .env points straight at the step-14 branch instead (step 14 has
			// no separate dev branch).
			HYPERDRIVE: bindings.hyperdrive({
				id: "484f995a91f44e1fbb1651a31bc18309",
			}),
			// The enterprise tier (TENANCY.md): one company's own database, in the
			// stockroom-enterprise-2 Neon project (branch step-14). The router refuses
			// the company if this binding is missing rather than fall back to the
			// shared database. Check both ids against `npx cf hyperdrive list`
			// after creating them: in step 07 a create command wrote the enterprise
			// id over HYPERDRIVE.
			HYPERDRIVE_DEDICATED_1: bindings.hyperdrive({
				id: "85862f006c0347939a7a6634c568a817",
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
				id: "d3f85bbf969d4b0ebf47d813363e7f23",
			}),
			// Each signed-in user's own state (src/state/): this Worker's UserState
			// class, one object per company and user.
			USER_STATE: bindings.durableObject({
				worker: "learn-mcp-step-14",
				exportName: "UserState",
			}),
			// Starts runs of the Workflow declared above and finds them again by id.
			SALES_REPORTS: bindings.workflow({
				name: "learn-mcp-step-14-generate-sales-report",
				worker: "learn-mcp-step-14",
				exportName: "GenerateSalesReport",
			}),
			// Orders per page of a report. The tests make it small, so their few
			// orders fill several pages.
			REPORT_PAGE_SIZE: bindings.text("1000"),
			// The producer side of bulk imports: bulk_import_orders sends batches
			// of rows here and returns straight away.
			ORDER_IMPORTS: bindings.queue<OrderImportMessage>({
				name: "learn-mcp-step-14-order-imports",
			}),
		},
		// The consumer side: Cloudflare calls this Worker's queue() handler with
		// messages from the same queue. A queue has one consumer, which is why the
		// step number is in the name: a later step that copied this config
		// unchanged would otherwise take these messages.
		triggers: [
			triggers.queue({
				name: "learn-mcp-step-14-order-imports",
				// Up to 5 messages a call. Each holds up to 50 rows, so one call
				// handles at most 250 rows.
				maxBatchSize: 5,
				// Don't wait longer than 5 seconds to collect those 5 messages, so a
				// small import starts quickly.
				maxBatchTimeout: 5,
				// After the first try, try a failed message 3 more times. The consumer
				// asks for 30, 60 and then 120 seconds between tries, which rides out
				// an outage of about 3 minutes. retryDelay is only used if the handler
				// crashes before it can ask.
				maxRetries: 3,
				retryDelay: 30,
				// At most 2 calls at once, so a big import can't crowd the small Neon
				// compute that the tools also use.
				maxConcurrency: 2,
				// Where a message goes when its retries run out, instead of being
				// deleted. Its consumer, below, marks the message's rows failed.
				deadLetterQueue: "learn-mcp-step-14-order-imports-dlq",
			}),
			// The dead-letter consumer: gives up on a message's rows, so the
			// import still finishes. Without it the message would be deleted when
			// the queue's retention ends (24 hours on the free plan) and the
			// import would wait forever.
			triggers.queue({
				name: "learn-mcp-step-14-order-imports-dlq",
				maxBatchSize: 5,
				maxBatchTimeout: 5,
				// Messages usually get here because Neon was down, so this consumer
				// is far more patient: 10 more tries, 1, 2, 4, 8, 16, 32 and then
				// four times 60 minutes apart, about 5 hours in all. That is well
				// inside the 24 hours. There is no queue after this one: a message
				// that fails for all 5 hours is deleted, and its last
				// import_message_retry log line holds the import id.
				maxRetries: 10,
				retryDelay: 60,
				// Never urgent, so one call at a time.
				maxConcurrency: 1,
			}),
		],
	},
});
