import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { callTool, currentToken } from "./mcp-client";

// 20 overlapping calls can take over vitest's default 5 seconds on the first,
// cold run of the local Workers runtime. A slow start is not a state bug, so
// these two tests get more time.
const CONCURRENT_TIMEOUT_MS = 20_000;

describe("the server keeps no state between requests", () => {
  it("answers 20 concurrent create_note calls, each saving its own note", async () => {
    const titles = Array.from({ length: 20 }, (_, i) => `Note ${i + 1}`);

    // Fire all 20 at once, so they overlap inside the same Worker isolate.
    const replies = await Promise.all(
      titles.map((title, i) => callTool("create_note", { title, body: "x" }, i + 1)),
    );

    const ids = replies.map(({ status, body }, i) => {
      expect(status).toBe(200);
      expect(body).toMatchObject({ jsonrpc: "2.0", id: i + 1, result: { structuredContent: { title: titles[i] } } });
      return String(body.result?.structuredContent?.id);
    });
    // Every call got its own note, so no two IDs collide.
    expect(new Set(ids).size).toBe(20);

    // Each note is read back from KV by a later, separate request.
    const reads = await Promise.all(ids.map((id) => callTool("get_note", { id })));
    reads.forEach(({ body }, i) => {
      expect(body.result?.structuredContent?.title).toBe(titles[i]);
    });
  }, CONCURRENT_TIMEOUT_MS);

  // Older (2025-era) clients send no protocol version and are served through
  // the handler's stateless fallback, which connects the server to a transport.
  // This is the case that fails if the factory hands back one shared McpServer.
  it("answers 20 concurrent create_note calls from older clients, each with its own note", async () => {
    const titles = Array.from({ length: 20 }, (_, i) => `Older client ${i + 1}`);

    const replies = await Promise.all(
      titles.map(async (title, i) => {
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
            params: { name: "create_note", arguments: { title, body: "x" } },
          }),
        });
        expect(response.status).toBe(200);
        // The fallback may answer as server-sent events, so check the raw text.
        return response.text();
      }),
    );

    replies.forEach((text, i) => {
      expect(text).toContain(`"${titles[i]}"`);
      expect(text).toContain(`"id":${i + 1}`);
    });
  }, CONCURRENT_TIMEOUT_MS);

  it("returns 404 for paths other than /mcp", async () => {
    const response = await exports.default.fetch("https://example.com/");
    expect(response.status).toBe(404);
  });
});
