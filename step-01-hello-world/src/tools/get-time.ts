import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

export function registerGetTime(server: McpServer): void {
  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        "Get the current date and time, in UTC or in a given IANA timezone. Use this whenever the user asks what time or date it is, here or somewhere else.",
      inputSchema: z.object({
        timezone: z
          .string()
          .max(64)
          .optional()
          .describe(
            "An IANA timezone name such as 'Asia/Karachi' or 'Europe/London'. Leave it out for UTC.",
          ),
      }),
      outputSchema: z.object({
        timezone: z.string(),
        iso: z.string(),
        formatted: z.string(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ timezone }) => {
      const zone = timezone ?? "UTC";
      const now = new Date();

      let formatted: string;
      try {
        // Intl throws a RangeError for a timezone it doesn't know.
        formatted = new Intl.DateTimeFormat("en-GB", {
          timeZone: zone,
          dateStyle: "full",
          timeStyle: "long",
        }).format(now);
      } catch {
        // A recoverable error: the model reads it and can retry with a valid name.
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Unknown timezone '${zone}'. Use an IANA name such as 'Asia/Karachi', 'Europe/London' or 'America/New_York'.`,
            },
          ],
        };
      }

      const result = { timezone: zone, iso: now.toISOString(), formatted };
      return {
        // The UTC format already ends in "UTC", so only name other zones.
        content: [
          { type: "text", text: zone === "UTC" ? `It is ${formatted}.` : `It is ${formatted} (${zone}).` },
        ],
        structuredContent: result,
      };
    },
  );
}
