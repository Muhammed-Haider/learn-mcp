import { type App, useApp, useHostStyles } from "@modelcontextprotocol/ext-apps/react";
import { useState } from "react";

// What the host hands a widget after its tool runs: the same result the model
// sees (text content plus structuredContent).
export type ToolResult = Parameters<NonNullable<App["ontoolresult"]>>[0];
// The arguments the model called the tool with (for example list_orders'
// filters), so a widget can call the same tool again with them.
export type ToolArguments = Record<string, unknown>;

// Every Stockroom widget starts the same way, so it lives here once:
// - connect to the host with the standard MCP Apps App class (no Claude- or
//   ChatGPT-only API, so the widget works in both);
// - listen for the tool's input and result BEFORE connecting, or the first
//   ones are missed;
// - apply the host's colours, fonts and light or dark theme (useHostStyles),
//   with theme.css as the fallback;
// - let the iframe grow and shrink with its content (autoResize).
export function useStockroomApp(name: string) {
  const [result, setResult] = useState<ToolResult | null>(null);
  const [args, setArgs] = useState<ToolArguments>({});
  const { app, isConnected, error } = useApp({
    appInfo: { name, version: "1.0.0" },
    capabilities: {},
    autoResize: true,
    onAppCreated: (created) => {
      created.ontoolinput = (input) => setArgs(input.arguments ?? {});
      created.ontoolresult = (next) => setResult(next);
    },
  });
  useHostStyles(app, app?.getHostContext());
  return { app, isConnected, error, result, args };
}

// The text of a result's content, for showing a tool's own error message.
export function resultText(result: ToolResult): string {
  return result.content
    .map((block) => (block.type === "text" ? block.text : ""))
    .join("\n")
    .trim();
}
