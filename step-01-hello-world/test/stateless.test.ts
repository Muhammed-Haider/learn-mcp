import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { callTool } from "./mcp-client";

describe("the server keeps no state between requests", () => {
  it("answers 20 concurrent greet calls, each with its own name", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `Learner ${i + 1}`);

    // Fire all 20 at once, so they overlap inside the same Worker isolate.
    const replies = await Promise.all(names.map((name, i) => callTool("greet", { name }, i + 1)));

    replies.forEach(({ status, body }, i) => {
      expect(status).toBe(200);
      expect(body).toMatchObject({
        jsonrpc: "2.0",
        id: i + 1,
        result: { structuredContent: { greeting: expect.stringContaining(`Hello, ${names[i]}!`) } },
      });
    });
  });

  // Older (2025-era) clients send no protocol version and are served through
  // the handler's stateless fallback, which connects the server to a transport.
  // This is the case that fails if the factory hands back one shared McpServer.
  it("answers 20 concurrent greet calls from older clients, each with its own name", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `Older client ${i + 1}`);

    const replies = await Promise.all(
      names.map(async (name, i) => {
        const response = await exports.default.fetch("https://example.com/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: i + 1,
            method: "tools/call",
            params: { name: "greet", arguments: { name } },
          }),
        });
        expect(response.status).toBe(200);
        // The fallback may answer as server-sent events, so check the raw text.
        return response.text();
      }),
    );

    replies.forEach((text, i) => {
      expect(text).toContain(`Hello, ${names[i]}!`);
      expect(text).toContain(`"id":${i + 1}`);
    });
  });

  it("returns 404 for paths other than /mcp", async () => {
    const response = await exports.default.fetch("https://example.com/");
    expect(response.status).toBe(404);
  });
});
