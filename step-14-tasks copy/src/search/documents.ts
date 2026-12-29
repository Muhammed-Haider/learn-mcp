import type pg from "pg";
import { toPgVector } from "./models.ts";
import type { SplitDocument } from "./passages.ts";

// Replaces one policy document for one company: the old version and all its
// passages go (ON DELETE CASCADE), the new title and passages come in. Must
// run inside a transaction that already has the company set, so either the
// whole new version is there or the old one still is. Used by the
// add_policy_document tool and by npm run embed (scripts/lib/policies.ts).
// Returns whether a previous version was replaced.
export async function replaceDocument(
  client: pg.Client,
  orgId: string,
  documentId: string,
  doc: SplitDocument,
  vectors: number[][],
  model: string,
): Promise<boolean> {
  if (vectors.length !== doc.passages.length) throw new Error("One vector per passage is needed.");
  const removed = await client.query("DELETE FROM policy_documents WHERE org_id = $1 AND document_id = $2", [orgId, documentId]);
  await client.query("INSERT INTO policy_documents (org_id, document_id, title) VALUES ($1, $2, $3)", [orgId, documentId, doc.title]);
  for (const [i, p] of doc.passages.entries()) {
    await client.query(
      `INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model)
       VALUES ($1, $2, $3, $4, $5::vector, $6)`,
      [orgId, documentId, p.line, p.content, toPgVector(vectors[i]!), model],
    );
  }
  return (removed.rowCount ?? 0) > 0;
}
