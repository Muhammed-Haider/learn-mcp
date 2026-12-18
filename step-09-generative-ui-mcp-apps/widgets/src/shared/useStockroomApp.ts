import { type App, useApp, useHostStyles } from "@modelcontextprotocol/ext-apps/react";
import { useState } from "react";

// What the host hands a widget after its tool runs: the same result the model
// sees (text content plus structuredContent).
export type ToolResult = Parameters<NonNullable<App["ontoolresult"]>>[0];

// Every Stockroom widget starts the same way, so it lives here once:
// - connect to the host with the standard MCP Apps App class (no Claude- or
//   ChatGPT-only API, so the widget works in both);
// - listen for the tool result BEFORE connecting, or the first one is missed;
// - apply the host's colours, fonts and light or dark theme (useHostStyles),
//   with theme.css as the fallback;
// - let the iframe grow and shrink with its content (autoResize).
export function useStockroomApp(name: string) {
  const [result, setResult] = useState<ToolResult | null>(null);
  const { app, isConnected, error } = useApp({
    appInfo: { name, version: "1.0.0" },
    capabilities: {},
    autoResize: true,
    onAppCreated: (created) => {
      created.ontoolresult = (next) => setResult(next);
    },
  });
  useHostStyles(app, app?.getHostContext());
  return { app, isConnected, error, result };
}
