import { describe, expect, it } from "vitest";
import { mcpRequest, resultOf } from "./mcp-client";

describe("tools/list", () => {
  it("lists the three sales tools and the admin tool, all read-only", async () => {
    const tools = resultOf((await mcpRequest("tools/list", {})).body).tools ?? [];
    const byName = Object.fromEntries(tools.map((t) => [t.name, t.annotations]));

    expect(Object.keys(byName).sort()).toEqual([
      "answer_business_question",
      "compare_designs",
      "describe_schema",
      "list_company_members",
    ]);
    for (const annotations of Object.values(byName)) {
      expect(annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    }
  });

  // ChatGPT refused to connect while a schema held a Unicode property escape
  // such as \p{Cc} in a "pattern". Those checks now run server-side only.
  it("advertises no Unicode property escapes in any schema", async () => {
    const result = resultOf((await mcpRequest("tools/list", {})).body);
    expect(JSON.stringify(result.tools)).not.toMatch(/\\\\[pP]\{/);
  });
});
