import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// ⚠️ A DELIBERATELY BAD version of create_note, kept only for comparison
// (see "Bad tool vs good tool" in step 02's NOTES.md). It is NOT registered in
// server.ts and must never be: a model that sees it beside the real notes
// tools would be more likely to pick the wrong one.
//
// Everything wrong with it is on purpose:
// - a vague name ("save" what? where?)
// - no title, no description, no parameter descriptions
// - a loose schema: any string of any length, a free-text "type", an
//   untyped "extra" field the model may fill with anything
// - no annotations, so hosts must assume it might delete things
// - no output schema, and a bare "ok" with no ID to refer back to
// - it overwrites whatever was saved under the same "key"
// - since step 04: it ignores the caller, so its keys aren't scoped to a
//   company and user, and any user could overwrite any other user's data
export function registerBadCreateNote(server: McpServer, kv: KVNamespace): void {
  server.registerTool(
    "save",
    {
      inputSchema: z.object({
        key: z.string(),
        text: z.string(),
        type: z.string().optional(),
        // z.unknown(): accepts anything at all, which is exactly the problem.
        extra: z.unknown().optional(),
      }),
    },
    async ({ key, text, type }) => {
      await kv.put(key, JSON.stringify({ text, type }));
      return { content: [{ type: "text", text: "ok" }] };
    },
  );
}
