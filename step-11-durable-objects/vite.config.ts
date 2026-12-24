import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

// cf builds the Worker with Cloudflare's Vite plugin, which reads
// cloudflare.config.ts.
export default defineConfig({
  plugins: [cloudflare()],
  resolve: {
    // One copy of Zod in the bundle. The MCP SDK imports "zod/v4" and Better
    // Auth imports "zod"; bundled separately, the Worker failed at startup with
    // "ZodLazy is not a constructor" (step 05). Both names are the same Zod 4
    // package, so send "zod/v4" (exactly, not "zod/v4/core") to "zod".
    alias: [{ find: /^zod\/v4$/, replacement: "zod" }],
  },
});
