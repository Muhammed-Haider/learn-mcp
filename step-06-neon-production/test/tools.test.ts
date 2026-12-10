import { describe, expect, it } from "vitest";
import { mcpRequest, resultOf } from "./mcp-client";

describe("tools/list", () => {
  it("lists the sales tools and the admin tool, with only create_order allowed to write", async () => {
    const tools = resultOf((await mcpRequest("tools/list", {})).body).tools ?? [];
    const byName = Object.fromEntries(tools.map((t) => [t.name, t.annotations]));

    expect(Object.keys(byName).sort()).toEqual([
      "answer_business_question",
      "compare_designs",
      "create_order",
      "describe_schema",
      "get_sales_summary",
      "list_company_members",
      "list_orders",
    ]);
    for (const [name, annotations] of Object.entries(byName)) {
      if (name === "create_order") {
        // It adds an order (not read-only), never removes or overwrites one
        // (not destructive), and calling it twice makes two orders (not idempotent).
        expect(annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false });
      } else {
        expect(annotations, name).toMatchObject({ readOnlyHint: true, destructiveHint: false });
      }
    }
  });

  // ChatGPT refused to connect while a schema held a Unicode property escape
  // such as \p{Cc} in a "pattern". Those checks now run server-side only.
  it("advertises no Unicode property escapes in any schema", async () => {
    const result = resultOf((await mcpRequest("tools/list", {})).body);
    expect(JSON.stringify(result.tools)).not.toMatch(/\\\\[pP]\{/);
  });
});
