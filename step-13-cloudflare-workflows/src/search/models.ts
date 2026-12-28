// Which embeddings model makes the vectors, and the one check every vector
// must pass. No imports, so the Worker, the tests and the scripts in
// scripts/ (run directly by Node) can all share it.

// bge-m3 on Workers AI (book field guide F4): 1,024 numbers per text.
export const WORKERS_AI_MODEL = "@cf/baai/bge-m3";
// The deterministic stand-in for tests and CI (src/search/test-embedder.ts).
// Not a model: it can't measure retrieval quality, only the wiring.
export const TEST_MODEL = "test-lexicon-v1";
// The column is vector(1024) (migration 0009), so every vector must match.
export const DIMENSIONS = 1024;

// Picked by the EMBEDDINGS variable: "test" in tests and CI, anything else
// means the real model.
export type EmbeddingsMode = "workers-ai" | "test";

export function embeddingsMode(value: string | undefined): EmbeddingsMode {
  return value === "test" ? "test" : "workers-ai";
}

export function modelName(mode: EmbeddingsMode): string {
  return mode === "test" ? TEST_MODEL : WORKERS_AI_MODEL;
}

export class EmbeddingError extends Error {
  override name = "EmbeddingError";
}

// Fails loudly unless there is one vector per text and every vector has
// exactly 1,024 finite numbers. Cloudflare's model page doesn't state the
// dimensions, so we check them rather than trust them (field guide F4): a
// wrong length would otherwise only show up as a Postgres error, or worse,
// as a search that quietly compares the wrong things.
export function checkVectors(vectors: unknown, expectedCount: number, model: string): number[][] {
  if (!Array.isArray(vectors) || vectors.length !== expectedCount) {
    throw new EmbeddingError(
      `${model} returned ${Array.isArray(vectors) ? vectors.length : "no"} vectors for ${expectedCount} texts.`,
    );
  }
  vectors.forEach((vector: unknown, i) => {
    if (!Array.isArray(vector) || vector.length !== DIMENSIONS) {
      const length = Array.isArray(vector) ? vector.length : typeof vector;
      throw new EmbeddingError(`${model} returned a vector of ${length} numbers for text ${i}; expected ${DIMENSIONS}.`);
    }
    if (!vector.every((n) => typeof n === "number" && Number.isFinite(n))) {
      throw new EmbeddingError(`${model} returned a vector with a non-number for text ${i}.`);
    }
  });
  return vectors as number[][];
}

// pgvector's text form of a vector, '[0.1,0.2,...]', sent as a parameter and
// cast with $n::vector in the SQL.
export function toPgVector(vector: number[]): string {
  return `[${vector.join(",")}]`;
}

// The lowest similarity (1 - cosine distance) a search accepts. Below it the
// tool abstains rather than offer the closest WRONG passage. Each model
// scores on its own scale, so each has its own thresholds (field guide F4),
// and policies and products get their own, because a short product query
// scores lower than a full question about a policy.
// bge-m3 policy threshold, tuned with npm run eval:retrieval on 2026-12-11:
// all twelve questions are right anywhere above 0.476 (the best off-topic
// score) and up to 0.669 (the lowest right answer). 0.55 sits near the
// middle, leaving room on both sides. Products stay at 0.5: the product-code
// queries ("20W", "10000mAh") found the right product first at about 0.545.
export type SearchKind = "policy" | "product";

export const THRESHOLDS: Record<string, Record<SearchKind, number>> = {
  [TEST_MODEL]: { policy: 0.3, product: 0.3 },
  [WORKERS_AI_MODEL]: { policy: 0.55, product: 0.5 },
};
