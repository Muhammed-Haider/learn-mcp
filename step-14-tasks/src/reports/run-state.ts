import type { ReportParams } from "./params";

// A report's row can say "running" while its run has broken off without
// managing to write that down, for example because Neon was unreachable. Only
// Cloudflare knows, so ask it. Call this only with an id found in Neon for the
// caller: Cloudflare knows nothing about companies.
export async function runState(workflow: Pick<Workflow<ReportParams>, "get">, id: string): Promise<"fine" | "broken" | "unknown"> {
  try {
    const { status } = await (await workflow.get(id)).status();
    return status === "errored" || status === "terminated" ? "broken" : "fine";
  } catch {
    // Never created, no longer kept, or Cloudflare can't say: trust the row.
    return "unknown";
  }
}
