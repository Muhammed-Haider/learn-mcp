import { readdir, readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import pg from "pg";
import { embeddingsMode, modelName } from "../src/search/models.ts";
import { thresholdFor } from "../src/search/search.ts";
import { testEmbed } from "../src/search/test-embedder.ts";
import type { PolicyFile } from "./lib/policies.ts";
import { runRetrievalEval, thresholdWindow, type QuestionSet } from "./lib/retrieval-eval.ts";
import { embedWithWorkersAi } from "./lib/workers-ai.ts";

// npm run eval:retrieval                     the real model (bge-m3), today's threshold
// npm run eval:retrieval -- --threshold 0.45 try another threshold
//
// Loads company-a and company-b's policies under eval-only company IDs, asks
// the twelve questions in evals/retrieval.json through the same SQL search as
// the tool, prints what came back, then ROLLS BACK: nothing is kept.
// Reports found-in-the-top-3 and correct abstentions, and the threshold
// window that would get both right. Exits with an error if either number is
// below the baseline for the model in evals/retrieval.json.
// Uses MIGRATION_DATABASE_URL from .env (point it at your step-09-dev branch).

const args = process.argv.slice(2);
const flag = args.indexOf("--threshold");
const override = flag >= 0 ? Number(args[flag + 1]) : undefined;
const url = process.env.MIGRATION_DATABASE_URL;
if (!url || (override !== undefined && !(override >= 0 && override <= 1))) {
  console.error("Usage: npm run eval:retrieval [-- --threshold 0.45]   (with MIGRATION_DATABASE_URL set in .env)");
  process.exit(1);
}

const mode = embeddingsMode(process.env.EMBEDDINGS);
const model = modelName(mode);
const threshold = override ?? thresholdFor(model);
const embedAll = (texts: string[]) => (mode === "test" ? Promise.resolve(texts.map(testEmbed)) : embedWithWorkersAi(texts));

async function readPolicies(folder: string): Promise<PolicyFile[]> {
  const dir = join("data", "policies", folder);
  const names = (await readdir(dir)).filter((f) => f.endsWith(".md") && f !== "README.md").sort();
  return Promise.all(names.map(async (f) => ({ documentId: basename(f, ".md"), text: await readFile(join(dir, f), "utf8") })));
}

const set = JSON.parse(await readFile(join("evals", "retrieval.json"), "utf8")) as QuestionSet;
const companies = [...new Set(set.questions.map((q) => q.company))];
const policies = Object.fromEntries(await Promise.all(companies.map(async (c) => [c, await readPolicies(c)] as const)));

// Product codes: search by meaning (the product descriptions, as
// find_products searches) beside search by words (the codes in the product
// name). Ranks are 1 = first. Vectors are compared here in memory: the sample
// descriptions come from migration 0009, so no company's rows are needed.
async function productCodes() {
  const codes = (set as QuestionSet & { product_codes?: { questions: { query: string; expect: string }[] } }).product_codes;
  if (!codes) return;
  const sql = await readFile(join("db", "migrations", "0009_search_by_meaning.sql"), "utf8");
  const products = [...sql.matchAll(/\('([^']+)',\s*'([^']+)'\)/g)].map((m) => ({ name: m[1]!, description: m[2]! }));
  const vectors = await embedAll([...products.map((p) => p.description), ...codes.questions.map((q) => q.query)]);
  const cosine = (x: number[], y: number[]) =>
    x.reduce((s, n, i) => s + n * y[i]!, 0) / (Math.hypot(...x) * Math.hypot(...y));
  const words = (t: string): string[] => t.toLowerCase().match(/[a-z0-9]+(?:-[a-z0-9]+)*/g) ?? [];
  console.log(`\nProduct codes: rank of the right product (of ${products.length}) by meaning vs by words`);
  for (const [i, q] of codes.questions.entries()) {
    const qv = vectors[products.length + i]!;
    const byMeaning = products
      .map((p, j) => ({ name: p.name, score: cosine(qv, vectors[j]!) }))
      .sort((x, y) => y.score - x.score);
    const qWords = words(q.query);
    const byWords = products
      .map((p) => ({ name: p.name, score: qWords.filter((w) => words(p.name).includes(w)).length }))
      .filter((p) => p.score > 0)
      .sort((x, y) => y.score - x.score);
    const rank = (list: { name: string }[]) => {
      const r = list.findIndex((p) => p.name === q.expect);
      return r < 0 ? "not found" : `#${r + 1}`;
    };
    const top = byMeaning[0]!;
    console.log(
      `  "${q.query}" -> ${q.expect}: meaning ${rank(byMeaning)} (top: ${top.name} ${top.score.toFixed(3)}), words ${rank(byWords)}`,
    );
  }
}

const client = new pg.Client({ connectionString: url });
client.on("error", (error) => console.error("Postgres connection error", error));
try {
  await client.connect();
  console.log(`Retrieval eval: ${model}, threshold ${threshold}, on ${new URL(url).hostname}\n`);
  const report = await runRetrievalEval(client, set, policies, embedAll, model, threshold);

  for (const r of report.results) {
    const expected = r.expect === "abstain" ? "abstain" : `${r.expect.document}:${r.expect.lines.join("/")}`;
    const got = r.top.map((p) => `${p.document_id}:${p.line} ${p.similarity.toFixed(3)}`).join(", ");
    console.log(`${r.passed ? "PASS" : "FAIL"}  [${r.company}] ${r.question}`);
    console.log(`      expected ${expected}   top ${set.top_k}: ${got}`);
  }

  const window = thresholdWindow(report);
  console.log(`\nFound in the top ${set.top_k}: ${report.found_in_top_3}/${report.answerable}`);
  console.log(`Correct abstentions: ${report.correct_abstentions}/${report.off_topic}`);
  console.log(
    window.low < window.high
      ? `Thresholds that get all twelve right: above ${window.low.toFixed(3)} and up to ${window.high.toFixed(3)}.`
      : `No single threshold gets all twelve right (best off-topic ${window.low.toFixed(3)}, lowest right answer ${window.high.toFixed(3)}).`,
  );

  await productCodes();

  const baseline = set.baseline[model];
  if (baseline && (report.found_in_top_3 < baseline.found_in_top_3 || report.correct_abstentions < baseline.correct_abstentions)) {
    console.error(`Below the baseline for ${model} (${baseline.found_in_top_3} found, ${baseline.correct_abstentions} abstentions).`);
    process.exitCode = 1;
  }
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
} finally {
  // Nothing the eval loaded is kept.
  await client.query("ROLLBACK").catch(() => {});
  await client.end();
}
