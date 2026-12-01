import { describe, expect, it } from "vitest";
import { callTool, mcpRequest, resultOf } from "./mcp-client";

describe("tools/list", () => {
  it("lists exactly greet and get_time, both marked read-only", async () => {
    const tools = resultOf((await mcpRequest("tools/list", {})).body).tools ?? [];

    expect(tools.map((t) => t.name).sort()).toEqual(["get_time", "greet"]);
    for (const tool of tools) {
      expect(tool.annotations).toMatchObject({ readOnlyHint: true, openWorldHint: false });
    }
  });
});

describe("greet", () => {
  it("greets the given name, trimming spaces", async () => {
    const result = resultOf((await callTool("greet", { name: "  Ayesha " })).body);

    expect(result.structuredContent).toEqual({
      greeting: "Hello, Ayesha! Welcome to Stockroom's MCP server.",
    });
  });

  // Bad input never reaches the tool: the schema rejects it with a clear error.
  it.each([
    ["missing", {}],
    ["empty", { name: "   " }],
    ["too long", { name: "a".repeat(101) }],
    ["hidden characters", { name: "Ali‮\u0007" }],
  ])("rejects a %s name", async (_label, args) => {
    const { body } = await callTool("greet", args);
    const failed = body.error !== undefined || body.result?.isError === true;
    expect(failed).toBe(true);
  });
});

describe("get_time", () => {
  it("uses UTC when no timezone is given", async () => {
    const result = resultOf((await callTool("get_time", {})).body);

    expect(result.structuredContent).toMatchObject({ timezone: "UTC", iso: expect.any(String) });
    expect(Date.parse(String(result.structuredContent?.iso))).not.toBeNaN();
    expect(result.content[0]?.text).toMatch(/^It is .+ UTC\.$/);
  });

  it("formats the time in the requested IANA timezone", async () => {
    const result = resultOf((await callTool("get_time", { timezone: "Asia/Karachi" })).body);

    expect(result.structuredContent).toMatchObject({ timezone: "Asia/Karachi" });
    expect(result.content[0]?.text).toContain("GMT+5 (Asia/Karachi)");
  });

  it("returns a recoverable error for an unknown timezone", async () => {
    const result = resultOf((await callTool("get_time", { timezone: "Mars/Base" })).body);

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("Unknown timezone 'Mars/Base'");
  });
});
