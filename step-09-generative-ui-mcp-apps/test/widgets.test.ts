import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { describe, expect, it } from "vitest";
import { WIDGET_URIS } from "../src/widgets/resources";
import { mcpRequest } from "./mcp-client";

// The MCP Apps widgets (step 09) as a host sees them: listed as resources,
// and each read back as one self-contained HTML file with the MCP Apps MIME
// type, which is what makes Claude and ChatGPT render it as a widget.
// Cross-company checks are in test/tenancy/cross-tenant.test.ts.

const uris = Object.values(WIDGET_URIS);

describe("widget resources", () => {
  it("lists the three widgets with the MCP Apps MIME type", async () => {
    const { status, body } = await mcpRequest("resources/list", {});
    expect(status).toBe(200);
    const resources = body.result?.resources ?? [];
    expect(resources.map((r) => r.uri).sort()).toEqual([...uris].sort());
    for (const resource of resources) {
      expect(resource.mimeType, resource.uri).toBe(RESOURCE_MIME_TYPE);
      expect(resource.title, resource.uri).toBeTruthy();
    }
  });

  it.each(uris)("serves %s as one self-contained HTML file", async (uri) => {
    const { body } = await mcpRequest("resources/read", { uri });
    const [content] = body.result?.contents ?? [];
    expect(content).toMatchObject({ uri, mimeType: RESOURCE_MIME_TYPE });
    const html = content!.text ?? "";
    expect(html).toMatch(/^<!doctype html>/i);
    // The React bundle is inlined. A widget that loads a script or stylesheet
    // from elsewhere renders blank, because the host's iframe blocks it.
    expect(html).toMatch(/<script type="module"[^>]*>[\s\S]{1000,}<\/script>/);
    expect(html).not.toMatch(/<script[^>]+\ssrc=|<link[^>]+rel="stylesheet"/i);
  });

  it("answers a widget URI that doesn't exist with an error, not someone else's widget", async () => {
    const { body } = await mcpRequest("resources/read", { uri: "ui://stockroom/orders-table.v0.html" });
    expect(body.result?.contents ?? []).toEqual([]);
    expect(body.error).toBeDefined();
  });
});
