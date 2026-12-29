import { join } from "node:path";
import react from "@vitejs/plugin-react";
import type { InlineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

// The widget build, kept apart from the Worker build (../vite.config.ts):
// widgets run in the browser inside the host's sandboxed iframe, the Worker
// runs in workerd, and they share no code or config.
//
// One build per widget, because vite-plugin-singlefile inlines everything
// into ONE html file and so takes one entry at a time. The host's iframe
// blocks loading scripts or styles from any other URL, so a widget must be a
// single self-contained file. scripts/build-widgets.ts calls this for each
// widget.

// The widgets this step builds. Each has src/<name>/index.html and main.tsx,
// and is built to dist/<name>/index.html, which src/widgets/resources.ts
// imports into the Worker.
export const WIDGETS = ["orders-table", "sales-chart", "order-form", "task-status"] as const;
export type WidgetName = (typeof WIDGETS)[number];

// This folder. Paths, not URLs: the Workers types loaded for the Worker
// define a URL that differs from Node's.
const here = import.meta.dirname;

export function widgetConfig(name: WidgetName): InlineConfig {
  return {
    // Not this file's default export: each call builds one widget.
    configFile: false,
    root: join(here, "src", name),
    plugins: [react(), viteSingleFile()],
    // Widgets reach nothing but the host, so no public folder and no .env.
    publicDir: false,
    envDir: false,
    logLevel: "warn",
    build: {
      outDir: join(here, "dist", name),
      emptyOutDir: true,
      // Modern browsers only: every MCP Apps host is an up-to-date browser or
      // a desktop app built on one.
      target: "es2022",
    },
  };
}
