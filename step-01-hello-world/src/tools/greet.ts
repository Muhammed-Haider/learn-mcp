import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

export function registerGreet(server: McpServer): void {
  server.registerTool(
    "greet",
    {
      title: "Greet someone",
      description:
        "Greet a person by name. Use this when the user asks you to say hello to, welcome or greet someone.",
      inputSchema: z.object({
        name: z
          .string()
          .trim()
          .min(1)
          .max(100)
          // No control or invisible format characters: the name is echoed
          // back into the model's context, so keep it plain visible text.
          .regex(/^[^\p{Cc}\p{Cf}]+$/u, "Use visible characters only.")
          .describe("The name of the person to greet, for example 'Ayesha'."),
      }),
      outputSchema: z.object({ greeting: z.string() }),
      // Reads nothing, changes nothing and talks to no outside system.
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ name }) => {
      const greeting = `Hello, ${name}! Welcome to Stockroom's MCP server.`;
      return {
        content: [{ type: "text", text: greeting }],
        structuredContent: { greeting },
      };
    },
  );
}
