import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { callTool, currentToken } from "./mcp-client";

// 20 overlapping calls can take over vitest's default 5 seconds on the first,
// cold run of the local Workers runtime. A slow start is not a state bug, so
// these two tests get more time.
const CONCURRENT_TIMEOUT_MS = 20_000;

describe("the server keeps no state between requests", () => {
  it("answers 20 concurrent tool calls, each with its own reply", async () => {
    // Fire all 20 at once, so they overlap inside the same Worker isolate.
    const replies = await Promise.all(
      Array.from({ length: 20 }, (_, i) => callTool("list_company_members", { limit: i + 1 }, i + 1)),
    );

    replies.forEach(({ status, body }, i) => {
      expect(status).toBe(200);
      // Each reply carries its own request ID: no answer went to the wrong call.
      expect(body).toMatchObject({ jsonrpc: "2.0", id: i + 1, result: { structuredContent: { truncated: false } } });
    });
  }, CONCURRENT_TIMEOUT_MS);

  // Older (2025-era) clients send no protocol version and are served through
  // the handler's stateless fallback, which connects the server to a transport.
  // This is the case that fails if the factory hands back one shared McpServer.
  it("answers 20 concurrent calls from older clients, each with its own reply", async () => {
    const replies = await Promise.all(
      Array.from({ length: 20 }, async (_, i) => {
        const response = await exports.default.fetch("https://example.com/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${currentToken()}`,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: i + 1,
            method: "tools/call",
            params: { name: "list_company_members", arguments: {} },
          }),
        });
        expect(response.status).toBe(200);
        // The fallback may answer as server-sent events, so check the raw text.
        return response.text();
      }),
    );

    replies.forEach((text, i) => {
      expect(text).toContain(`"id":${i + 1}`);
      expect(text).toContain("members");
    });
  }, CONCURRENT_TIMEOUT_MS);

  it("returns 404 for paths other than /mcp", async () => {
    const response = await exports.default.fetch("https://example.com/");
    expect(response.status).toBe(404);
  });
});
