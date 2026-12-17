import type pg from "pg";
import { replaceDocument } from "../../src/search/documents.ts";
import { splitIntoPassages } from "../../src/search/passages.ts";
import { nearestPassages, type ScoredPassage } from "../../src/search/search.ts";
import type { Embedder, PolicyFile } from "./policies.ts";

// The retrieval eval, shared by npm run eval:retrieval (the real model, run
// by you to measure and tune) and test/retrieval.test.ts (the test embedder,
// run by CI to catch a drop). Both go through the same SQL search the tool
// uses (nearestPassages), so the eval measures what the tool really does.

export type Expectation = { document: string; lines: number[] } | "abstain";

export interface EvalQuestion {
  company: string;
  question: string;
  expect: Expectation;
}

export interface QuestionSet {
  top_k: number;
  baseline: Record<string, { found_in_top_3: number; correct_abstentions: number }>;
  questions: EvalQuestion[];
}

export interface QuestionResult extends EvalQuestion {
  top: ScoredPassage[];
  // The similarity of the best passage the question expects, if it was in the top k.
  expected_similarity: number | null;
  passed: boolean;
}

export interface EvalReport {
  model: string;
  threshold: number;
  found_in_top_3: number;
  answerable: number;
  correct_abstentions: number;
  off_topic: number;
  results: QuestionResult[];
}

// Each company's passages are loaded under an eval-only company ID, so the
// eval never touches a real company's rows.
export const evalOrgId = (company: string) => `eval-${company}`;

// Loads the policies and asks every question inside ONE transaction that the
// caller rolls back, so the database is left exactly as it was.
export async function runRetrievalEval(
  client: pg.Client,
  set: QuestionSet,
  policies: Record<string, PolicyFile[]>,
  embedAll: Embedder,
  model: string,
  threshold: number,
): Promise<EvalReport> {
  // Embed everything first, in one batch, before the transaction opens.
  const docs = Object.entries(policies).flatMap(([company, files]) =>
    files.map((f) => ({ company, documentId: f.documentId, ...splitIntoPassages(f.text) })),
  );
  const passageTexts = docs.flatMap((d) => d.passages.map((p) => p.content));
  const vectors = await embedAll([...passageTexts, ...set.questions.map((q) => q.question)]);
  const questionVectors = vectors.slice(passageTexts.length);

  await client.query("BEGIN");
  let v = 0;
  for (const d of docs) {
    const orgId = evalOrgId(d.company);
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    await replaceDocument(client, orgId, d.documentId, d, vectors.slice(v, v + d.passages.length), model);
    v += d.passages.length;
  }

  const results: QuestionResult[] = [];
  for (const [i, q] of set.questions.entries()) {
    const orgId = evalOrgId(q.company);
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const top = await nearestPassages(client, orgId, questionVectors[i]!, model, set.top_k);
    const kept = top.filter((p) => p.similarity >= threshold);
    let passed: boolean;
    let expected_similarity: number | null = null;
    if (q.expect === "abstain") {
      passed = kept.length === 0;
    } else {
      const expect = q.expect;
      const hit = top.find((p) => p.document_id === expect.document && expect.lines.includes(p.line));
      expected_similarity = hit?.similarity ?? null;
      passed = hit !== undefined && hit.similarity >= threshold;
    }
    results.push({ ...q, top, expected_similarity, passed });
  }

  const answerable = results.filter((r) => r.expect !== "abstain");
  const offTopic = results.filter((r) => r.expect === "abstain");
  return {
    model,
    threshold,
    found_in_top_3: answerable.filter((r) => r.passed).length,
    answerable: answerable.length,
    correct_abstentions: offTopic.filter((r) => r.passed).length,
    off_topic: offTopic.length,
    results,
  };
}

// The thresholds that would keep every right answer AND abstain on every
// off-topic question: above the best off-topic score, at or below the lowest
// right-answer score. Empty (low > high) means no single threshold does both.
export function thresholdWindow(report: EvalReport): { low: number; high: number } {
  const offTopicBest = Math.max(0, ...report.results.filter((r) => r.expect === "abstain").map((r) => r.top[0]?.similarity ?? 0));
  const rightLowest = Math.min(
    1,
    ...report.results.filter((r) => r.expect !== "abstain").map((r) => r.expected_similarity ?? 0),
  );
  return { low: offTopicBest, high: rightLowest };
}
