import { readdir, readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import pg from "pg";
import { replaceDocument } from "../src/search/documents.ts";
import { TEST_MODEL, toPgVector } from "../src/search/models.ts";
import { splitIntoPassages } from "../src/search/passages.ts";
import { PASSAGE_SEARCH_SQL } from "../src/search/search.ts";
import { testEmbed } from "../src/search/test-embedder.ts";

// npm run db:explain                   5,000 extra passages for the big case
// npm run db:explain -- --rows 20000   more, to see the gap grow
//
// Shows with EXPLAIN ANALYZE whether search_sales_policy's query uses the
// HNSW index (migration 0010), at today's size and at a big size, and
// measures what each passage costs in storage. Everything happens in ONE
// transaction that is rolled back: nothing is kept.
//   1. Small: company-a's real policies (about 15 passages) under an
//      eval-only company. Expect a sequential scan: reading 15 rows is
//      cheaper than walking an index.
//   2. Big: N random passages for a second eval-only company, then the same
//      query with the index allowed, and again with index scans turned off
//      (the exact scan), to compare plans and times.
// Uses the test embedder: a plan depends on sizes, not on what the vectors
// mean, so no Workers AI token is needed. Uses MIGRATION_DATABASE_URL.

const args = process.argv.slice(2);
const flag = args.indexOf("--rows");
const rows = flag >= 0 ? Number(args[flag + 1]) : 5000;
const url = process.env.MIGRATION_DATABASE_URL;
if (!url || !Number.isInteger(rows) || rows < 100 || rows > 50000) {
  console.error("Usage: npm run db:explain [-- --rows 5000]   (100 to 50,000; MIGRATION_DATABASE_URL set in .env)");
  process.exit(1);
}

const SMALL = "eval-explain-small";
const BIG = "eval-explain-big";
const question = toPgVector(testEmbed("Can I give a new customer 15% off?"));

const client = new pg.Client({ connectionString: url });
client.on("error", (error) => console.error("Postgres connection error", error));

async function explain(label: string, orgId: string) {
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
  await client.query("SET LOCAL hnsw.iterative_scan = strict_order"); // as the tool does
  const { rows: plan } = await client.query<{ "QUERY PLAN": string }>(`EXPLAIN (ANALYZE, COSTS OFF) ${PASSAGE_SEARCH_SQL}`, [
    orgId,
    question,
    TEST_MODEL,
    3,
  ]);
  // The question's 1,024 numbers are printed as $question, to keep plans readable.
  const lines = plan.map((r) => r["QUERY PLAN"].replace(/'\[[^\]]*\]'::vector/g, "$question"));
  const uses = lines.some((l) => l.includes("policy_passages_embedding_hnsw")) ? "USES the HNSW index" : "does NOT use the index";
  console.log(`\n--- ${label}: ${uses}`);
  for (const l of lines) console.log(`    ${l}`);
}

async function size(): Promise<{ table: number; index: number }> {
  const { rows: r } = await client.query<{ table: string; index: string }>(
    `SELECT pg_table_size('policy_passages') AS table,
            pg_relation_size('policy_passages_embedding_hnsw') AS index`,
  );
  return { table: Number(r[0]!.table), index: Number(r[0]!.index) };
}

try {
  await client.connect();
  const { rows: v } = await client.query<{ extversion: string }>("SELECT extversion FROM pg_extension WHERE extname = 'vector'");
  console.log(`pgvector ${v[0]?.extversion ?? "not installed"} on ${new URL(url).hostname}`);

  await client.query("BEGIN");

  // 1. Small: the real company-a policies.
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [SMALL]);
  const dir = join("data", "policies", "company-a");
  let small = 0;
  for (const f of (await readdir(dir)).filter((n) => n.endsWith(".md"))) {
    const doc = splitIntoPassages(await readFile(join(dir, f), "utf8"));
    await replaceDocument(client, SMALL, basename(f, ".md"), doc, doc.passages.map((p) => testEmbed(p.content)), TEST_MODEL);
    small += doc.passages.length;
  }
  await client.query("ANALYZE policy_passages");
  await explain(`Small (${small} passages)`, SMALL);

  // 2. Big: random 1,024-number vectors, made inside Postgres. Measures the
  // storage they add to the table and to the index.
  const before = await size();
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [BIG]);
  await client.query("INSERT INTO policy_documents (org_id, document_id, title) VALUES ($1, 'bulk', 'Bulk test')", [BIG]);
  console.log(`\nInserting ${rows.toLocaleString()} random passages (this can take a minute: the index is built as they go in)...`);
  await client.query(
    `INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model)
     SELECT $1, 'bulk', g.n, repeat('Bulk rule text for sizing. ', 6),
            -- WHERE g.n > 0 ties the inner query to each outer row, so every
            -- passage gets its own random vector, not one shared copy.
            (SELECT array_agg(random() - 0.5) FROM generate_series(1, 1024) AS d WHERE g.n > 0)::vector, $2
       FROM generate_series(1, $3::int) AS g(n)`,
    [BIG, TEST_MODEL, rows],
  );
  const after = await size();
  await client.query("ANALYZE policy_passages");
  await explain(`Big (${rows.toLocaleString()} passages), index allowed`, BIG);

  await client.query("SET LOCAL enable_indexscan = off");
  await explain(`Big (${rows.toLocaleString()} passages), exact scan (index scans off)`, BIG);

  const perTable = (after.table - before.table) / rows;
  const perIndex = (after.index - before.index) / rows;
  const kb = (bytes: number) => `${(bytes / 1024).toFixed(1)} KB`;
  console.log(`\nStorage per passage: table ${kb(perTable)}, HNSW index ${kb(perIndex)}, total ${kb(perTable + perIndex)}`);
  console.log(`Per 1,000 passages: ${((perTable + perIndex) * 1000 / 1024 / 1024).toFixed(1)} MB`);
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
} finally {
  await client.query("ROLLBACK").catch(() => {});
  await client.end();
}
