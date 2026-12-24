import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { build } from "vite";
import { WIDGETS, widgetConfig } from "../widgets/vite.config.ts";

// npm run build:widgets
// Builds each React widget into one self-contained HTML file,
// widgets/dist/<name>/index.html, which the Worker imports with ?raw
// (src/widgets/resources.ts) and serves as a ui:// resource.
//
// npm runs this before `npm run dev`, `npm test` and `npm run deploy`
// (predev, pretest, predeploy in package.json), so the Worker never ships or
// tests stale widgets. widgets/dist/ is build output and is not committed.

for (const name of WIDGETS) {
  await build(widgetConfig(name));
  const html = await readFile(join(import.meta.dirname, "..", "widgets", "dist", name, "index.html"), "utf8");

  // The host's iframe can't fetch other files, so a widget that still links
  // a script or stylesheet would render blank. Fail the build instead.
  if (/<script[^>]+\ssrc=|<link[^>]+rel="stylesheet"/i.test(html)) {
    throw new Error(`${name}: the built HTML still loads an outside file; it must be self-contained.`);
  }
  console.log(`${name}: ${(Buffer.byteLength(html) / 1024).toFixed(1)} KB`);
}
