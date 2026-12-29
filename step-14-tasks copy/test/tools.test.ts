import { describe, expect, it } from "vitest";
import { mcpRequest, resultOf } from "./mcp-client";

describe("tools/list", () => {
  it("lists every tool, and only the twelve that change things are marked as writing", async () => {
    const tools = resultOf((await mcpRequest("tools/list", {})).body).tools ?? [];
    const byName = Object.fromEntries(tools.map((t) => [t.name, t.annotations]));

    expect(Object.keys(byName).sort()).toEqual([
      "add_policy_document",
      "add_to_draft",
      "answer_business_question",
      "approve_report",
      "bulk_import_orders",
      "clear_draft",
      "compare_designs",
      "create_order",
      "describe_schema",
      "find_products",
      "generate_sales_report",
      "get_company_settings",
      "get_import_status",
      "get_report_status",
      "get_sales_summary",
      "invite_member",
      "list_company_members",
      "list_my_companies",
      "list_orders",
      "remove_member",
      "search_sales_policy",
      "start_order",
      "start_sales_report",
      "submit_draft",
      "update_company_playbook",
      "update_company_settings",
      "view_draft",
    ]);
    // Only these may change anything; every other tool is read-only.
    const writers: Record<string, Record<string, boolean>> = {
      // Adds an order, never removes one; twice makes two orders.
      create_order: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      // Adds orders, never removes one; the same CSV twice is one import.
      bulk_import_orders: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
      // Adds a report; once it has ended, the same call makes another one.
      generate_sales_report: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      start_sales_report: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      // Publishes a draft; approving it twice publishes it once.
      approve_report: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
      // Edits an unsubmitted draft; quantities are replaced, so twice is the same as once.
      add_to_draft: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
      // Throws the draft away for good.
      clear_draft: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
      // Turns the draft into an order; the same draft never becomes two.
      submit_draft: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
      // Overwrites settings in place; the same values twice give the same result.
      update_company_settings: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
      // Replaces the whole company playbook; the same playbook twice gives the same result.
      update_company_playbook: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
      // Adds an invitation; asking again returns the same one.
      invite_member: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
      // Replaces a whole policy document (the old rules go); the same document twice gives the same result.
      add_policy_document: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
      // Takes a person's access away.
      remove_member: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    };
    for (const [name, annotations] of Object.entries(byName)) {
      expect(annotations, name).toMatchObject(writers[name] ?? { readOnlyHint: true, destructiveHint: false });
    }
  });

  // ChatGPT refused to connect while a schema held a Unicode property escape
  // such as \p{Cc} in a "pattern". Those checks now run server-side only.
  it("advertises no Unicode property escapes in any schema", async () => {
    const result = resultOf((await mcpRequest("tools/list", {})).body);
    expect(JSON.stringify(result.tools)).not.toMatch(/\\\\[pP]\{/);
  });
});
