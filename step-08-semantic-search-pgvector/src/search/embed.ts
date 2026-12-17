import { checkVectors, embeddingsMode, EmbeddingError, modelName, WORKERS_AI_MODEL } from "./models.ts";
import { testEmbed } from "./test-embedder.ts";

// Embeds texts inside the Worker: through the AI binding with bge-m3, or with
// the test embedder when EMBEDDINGS is "test" (the test config sets it).
//
// The question and the passages MUST use the same model. Each model has its
// own "map" of meaning: number 17 in one model's vector means something
// different from number 17 in another's, even when both have 1,024 numbers.
// Comparing a question from one model with passages from another is like
// comparing GPS coordinates with street addresses: the numbers line up, the
// answers are random. So every stored vector records its model, and a search
// only reads rows from the model it used for the question.

export interface Embedded {
  model: string;
  vectors: number[][];
}

// Small batches keep one call well inside the model's input limit.
const BATCH = 50;

export async function embed(env: Env, texts: string[]): Promise<Embedded> {
  // String(): in cloudflare.config.ts the variable's type is its deployed
  // value, "workers-ai"; the tests set it to "test".
  const mode = embeddingsMode(String(env.EMBEDDINGS));
  const model = modelName(mode);
  if (texts.length === 0) return { model, vectors: [] };

  if (mode === "test") return { model, vectors: checkVectors(texts.map(testEmbed), texts.length, model) };

  const vectors: unknown[] = [];
  for (let i = 0; i < texts.length; i += BATCH) {
    const batch = texts.slice(i, i + BATCH);
    let output: unknown;
    try {
      output = await env.AI.run(WORKERS_AI_MODEL, { text: batch });
    } catch (error) {
      throw new EmbeddingError(`Workers AI could not embed the text: ${(error as Error).message}`);
    }
    const data = (output as { data?: unknown }).data;
    if (!Array.isArray(data)) throw new EmbeddingError(`${WORKERS_AI_MODEL} returned no embeddings.`);
    vectors.push(...data);
  }
  return { model, vectors: checkVectors(vectors, texts.length, model) };
}
