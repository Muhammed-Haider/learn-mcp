import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// Created once, when the Worker starts. The handler itself holds no request
// data: on every request it calls `createServer` to build a fresh McpServer,
// answers that one request, and throws the server away.
const mcpHandler = createMcpHandler(createServer, { route: "/mcp" });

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
