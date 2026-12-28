import type pg from "pg";
import { type SearchKind, THRESHOLDS, toPgVector } from "./models.ts";

// The two searches by meaning, as SQL run inside the caller's company
// transaction (forTenant in src/db/client.ts). Row-level security already
// limits every row to that company; the explicit org_id filter is a second
// lock, and keeps the company and the embedding in the same WHERE, as the
// book's queries do (lesson 19.13).
//
// ORDER BY embedding <=> $vector with a LIMIT is the shape a vector index can
// use later; ordering by the computed similarity never could. Similarity is
// 1 - cosine distance, so 1 is the same direction and 0 is unrelated.

export interface ScoredPassage {
  document_id: string;
  title: string;
  line: number;
  text: string;
  similarity: number;
}

export interface ScoredProduct {
  name: string;
  category: string;
  list_price: number;
  description: string;
  similarity: number;
}

export function thresholdFor(model: string, kind: SearchKind = "policy"): number {
  return THRESHOLDS[model]?.[kind] ?? 0.5;
}

// The models a company's rows were embedded with, when none match the
// question's. A search across two models would compare unrelated numbers.
export async function otherModels(client: pg.Client, orgId: string, table: "policy_passages" | "products"): Promise<string[]> {
  const column = table === "products" ? "description_model" : "embedding_model";
  const { rows } = await client.query<{ model: string }>(
    `SELECT DISTINCT ${column} AS model FROM ${table} WHERE org_id = $1 AND ${column} IS NOT NULL`,
    [orgId],
  );
  return rows.map((r) => r.model);
}

// With an HNSW index (migration 0010), keep scanning until LIMIT rows of THIS
// company are found, rather than stopping after the 40 nearest rows of every
// company and filtering most away (lesson 19.13). SET LOCAL lasts only until
// the end of the caller's transaction. Without the index it changes nothing.
async function useIterativeScan(client: pg.Client): Promise<void> {
  await client.query("SET LOCAL hnsw.iterative_scan = strict_order");
}

export async function nearestPassages(
  client: pg.Client,
  orgId: string,
  question: number[],
  model: string,
  limit: number,
): Promise<ScoredPassage[]> {
  await useIterativeScan(client);
  const { rows } = await client.query<ScoredPassage>(
    PASSAGE_SEARCH_SQL,
    [orgId, toPgVector(question), model, limit],
  );
  return rows;
}

// Exported so npm run db:explain explains exactly the query the tool runs.
export const PASSAGE_SEARCH_SQL = `SELECT p.document_id, d.title, p.line, p.content AS text,
            round((1 - (p.embedding <=> $2::vector))::numeric, 3)::float8 AS similarity
       FROM policy_passages p
       JOIN policy_documents d USING (org_id, document_id)
      WHERE p.org_id = $1 AND p.embedding_model = $3
      ORDER BY p.embedding <=> $2::vector
      LIMIT $4`;

export async function nearestProducts(
  client: pg.Client,
  orgId: string,
  query: number[],
  model: string,
  limit: number,
): Promise<ScoredProduct[]> {
  await useIterativeScan(client);
  const { rows } = await client.query<ScoredProduct>(
    `SELECT p.name, c.name AS category, p.list_price::float8 AS list_price, p.description,
            round((1 - (p.description_embedding <=> $2::vector))::numeric, 3)::float8 AS similarity
       FROM products p
       JOIN categories c USING (org_id, category_id)
      WHERE p.org_id = $1 AND p.description_model = $3
      ORDER BY p.description_embedding <=> $2::vector
      LIMIT $4`,
    [orgId, toPgVector(query), model, limit],
  );
  return rows;
}
