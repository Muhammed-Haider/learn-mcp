import { createMcpHandler } from "agents/mcp/server";
import { callerFromAuthInfo } from "./auth/caller";
import { corsPreflight, isPublicOAuthPath, withCors } from "./auth/cors";
import { AUTH_BASE_PATH, CONSENT_PATH, createAuth, SELECT_COMPANY_PATH, SIGN_IN_PATH } from "./auth/config";
import { consentPage, PAGE_SCRIPT_PATH, pageScript, selectCompanyPage, signInPage } from "./auth/pages";
import { protectMcp } from "./auth/protect-mcp";
import { createServer } from "./server";

// Created once, when the Worker starts. The handler itself holds no request
// data: on every request it calls `createServer` to build a fresh McpServer,
// answers that one request, and throws the server away. `authInfo` is what
// protectMcp verified for THIS request, so each server knows its caller.
const mcpHandler = createMcpHandler(
  ({ authInfo }) => createServer(callerFromAuthInfo(authInfo), notesChanged),
  { route: "/mcp" },
);

// Sends notifications/resources/list_changed through the handler's event bus.
// The bus lives in this Worker instance's memory, so only a client holding an
// open subscriptions/listen stream on this same instance hears it. Cloudflare
// runs many instances and sends each request to any of them, so a listener on
// another instance misses it. That's fine here: clients re-read
// resources/list when they show the picker, so a missed notice only delays
// the list. Reaching every listener needs one shared place to hold the
// streams, such as a Durable Object (step 11).
function notesChanged(): void {
  mcpHandler.notify.resourcesChanged();
}

// The default export must be an object with `fetch`, not the handler itself,
// because Wrangler treats a bare function export as a WorkerEntrypoint class.
export default {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);

    // A fresh Better Auth instance for each request, as the book's field
    // guide (F3) does. Better Auth starts database work when it is created,
    // and a Worker may only do I/O inside a request, never at startup or on
    // behalf of another request. Creating it is cheap: all its data is in D1.
    const auth = createAuth(env);

    // The MCP endpoint: a valid access token is required. A browser's CORS
    // preflight (OPTIONS) carries no token by design, so it goes straight to
    // the handler, which only answers it with CORS headers.
    if (pathname === "/mcp") {
      if (request.method === "OPTIONS") return mcpHandler(request, env, ctx);
      return protectMcp(auth, env, (req, authInfo) => mcpHandler.fetch(req, { authInfo }))(request);
    }

    // Better Auth: its API under /api/auth, and the discovery documents
    // clients read after a 401: /.well-known/oauth-protected-resource/mcp
    // (who protects /mcp) and /.well-known/oauth-authorization-server/api/auth
    // (where to sign in and get tokens).
    if (pathname.startsWith(`${AUTH_BASE_PATH}/`) || pathname.startsWith("/.well-known/")) {
      // Public OAuth endpoints also answer browser-based clients (see cors.ts).
      if (isPublicOAuthPath(pathname)) {
        if (request.method === "OPTIONS") return corsPreflight();
        return withCors(await auth.handler(request));
      }
      return auth.handler(request);
    }

    // Our sign-in pages (GET only; their forms post to /api/auth).
    if (request.method === "GET") {
      switch (pathname) {
        case SIGN_IN_PATH:
          return signInPage();
        case SELECT_COMPANY_PATH:
          return selectCompanyPage(auth, request);
        case CONSENT_PATH:
          return consentPage(auth, request);
        case PAGE_SCRIPT_PATH:
          return pageScript();
      }
    }

    // Everything else (/, /favicon.ico, scanners probing for admin pages)
    // gets a plain 404 instead of an MCP error.
    return new Response("Not found. The MCP endpoint is /mcp.", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
