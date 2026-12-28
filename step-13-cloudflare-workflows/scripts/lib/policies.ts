import type pg from "pg";
import { replaceDocument } from "../../src/search/documents.ts";
import { toPgVector } from "../../src/search/models.ts";
import { splitIntoPassages } from "../../src/search/passages.ts";

// Loads one company's policy documents and product embeddings, as its
// database owner. Used by npm run embed (scripts/embed.ts) and by the tests,
// so both load passages exactly the same way.

export interface PolicyFile {
  documentId: string; // the file name without .md, e.g. "discounts"
  text: string;
}

export type Embedder = (texts: string[]) => Promise<number[][]>;

export interface LoadResult {
  documents: { documentId: string; title: string; passages: number }[];
  products: number;
}

export async function loadPolicies(
  client: pg.Client,
  orgId: string,
  files: PolicyFile[],
  embedAll: Embedder,
  model: string,
): Promise<LoadResult> {
  const documents = files.map((f) => ({ documentId: f.documentId, ...splitIntoPassages(f.text) }));
  const products = (
    await client.query<{ product_id: number; description: string }>(
      "SELECT product_id, description FROM products WHERE org_id = $1 AND description IS NOT NULL ORDER BY product_id",
      [orgId],
    )
  ).rows;

  // Embed everything BEFORE the transaction, so a slow or failed model call
  // never holds the database open, and nothing changes if it fails.
  const passageTexts = documents.flatMap((d) => d.passages.map((p) => p.content));
  const vectors = await embedAll([...passageTexts, ...products.map((p) => p.description)]);

  await client.query("BEGIN");
  try {
    // The owner bypasses row-level security, so every row names the company
    // explicitly; set_config still marks the transaction as this company's.
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    let v = 0;
    for (const doc of documents) {
      const vectorsForDoc = vectors.slice(v, v + doc.passages.length);
      v += doc.passages.length;
      await replaceDocument(client, orgId, doc.documentId, doc, vectorsForDoc, model);
    }
    for (const p of products) {
      await client.query(
        "UPDATE products SET description_embedding = $3::vector, description_model = $4 WHERE org_id = $1 AND product_id = $2",
        [orgId, p.product_id, toPgVector(vectors[v++]!), model],
      );
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  }
  return {
    documents: documents.map((d) => ({ documentId: d.documentId, title: d.title, passages: d.passages.length })),
    products: products.length,
  };
}
