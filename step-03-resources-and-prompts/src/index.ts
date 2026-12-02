import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// Created once, when the Worker starts. The handler itself holds no request
// data: on every request it calls `createServer` to build a fresh McpServer,
// answers that one request, and throws the server away.
const mcpHandler = createMcpHandler(() => createServer(notesChanged), { route: "/mcp" });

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
  fetch(request, env, ctx) {
    // Only /mcp is an MCP endpoint. Everything else (/, /favicon.ico, scanners
    // probing for admin pages) gets a plain 404 instead of an MCP error.
    const url = new URL(request.url);
    if (url.pathname === "/mcp") {
      return mcpHandler(request, env, ctx);
    }
    return new Response("Not found. The MCP endpoint is /mcp.", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
