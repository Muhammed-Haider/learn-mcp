import { checkVectors, EmbeddingError, WORKERS_AI_MODEL } from "../../src/search/models.ts";

// Embeds texts with bge-m3 from YOUR computer, through Workers AI's REST API
// (the Worker uses its AI binding instead, src/search/embed.ts). Same model,
// same check, so passages loaded here match questions embedded in the Worker.
//
// The token lives in .secrets/workers-ai.env (git-ignored), named
// WORKERS_AI_API_TOKEN on purpose: cf picks up any CLOUDFLARE_API_TOKEN it
// finds in the environment or a .env file and would use it for deploys too.
// Make the token in the Cloudflare dashboard (My Profile, API Tokens) with
// only the Workers AI Read and Edit permissions.

const BATCH = 50;

export async function embedWithWorkersAi(texts: string[]): Promise<number[][]> {
  const token = process.env.WORKERS_AI_API_TOKEN;
  const account = process.env.WORKERS_AI_ACCOUNT_ID;
  if (!token || !account) {
    throw new EmbeddingError(
      "Set WORKERS_AI_API_TOKEN and WORKERS_AI_ACCOUNT_ID in .secrets/workers-ai.env (see .env.example), " +
        "or run with EMBEDDINGS=test for the test embedder.",
    );
  }
  const url = `https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${WORKERS_AI_MODEL}`;
  const vectors: unknown[] = [];
  for (let i = 0; i < texts.length; i += BATCH) {
    const batch = texts.slice(i, i + BATCH);
    const response = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ text: batch }),
    });
    const body = (await response.json().catch(() => null)) as {
      success?: boolean;
      result?: { data?: unknown };
      errors?: { message?: string }[];
    } | null;
    if (!response.ok || !body?.success || !Array.isArray(body.result?.data)) {
      const reason = body?.errors?.map((e) => e.message).join("; ") || `HTTP ${response.status}`;
      throw new EmbeddingError(`Workers AI refused the request: ${reason}`);
    }
    vectors.push(...body.result.data);
  }
  return checkVectors(vectors, texts.length, WORKERS_AI_MODEL);
}
