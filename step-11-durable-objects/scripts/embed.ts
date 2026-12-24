import { readdir, readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import pg from "pg";
import { embeddingsMode, modelName } from "../src/search/models.ts";
import { testEmbed } from "../src/search/test-embedder.ts";
import { companyDatabaseUrl } from "./lib/company-database.ts";
import { loadPolicies, type PolicyFile } from "./lib/policies.ts";
import { embedWithWorkersAi } from "./lib/workers-ai.ts";

// npm run embed -- <company-id> <policies-folder>
//   for example: npm run embed -- <your-company-id> company-a
//
// Loads one company's policies for search by meaning:
// 1. reads every data/policies/<folder>/*.md (one document per file),
// 2. splits each into passages, one numbered rule per passage, with its line,
// 3. embeds the passages, and the company's product descriptions, with
//    bge-m3 on Workers AI (or the test embedder when EMBEDDINGS=test),
// 4. replaces those documents for the company, in its own database (shared
//    or dedicated, per the tenants table), in one transaction.
// Run it again after changing a policy or the model: it replaces, never adds
// duplicates. Your company ID is the Better Auth organization ID (see
// scripts/seed-my-company.ts for how to look it up).

const [orgId, folder] = process.argv.slice(2);
const sharedUrl = process.env.MIGRATION_DATABASE_URL;
if (!orgId || !folder || !sharedUrl) {
  console.error("Usage: npm run embed -- <company-id> <policies-folder>   (with MIGRATION_DATABASE_URL set in .env)");
  process.exit(1);
}

const mode = embeddingsMode(process.env.EMBEDDINGS);
const model = modelName(mode);
const embedAll = (texts: string[]) => (mode === "test" ? Promise.resolve(texts.map(testEmbed)) : embedWithWorkersAi(texts));

async function readPolicies(dir: string): Promise<PolicyFile[]> {
  const names = (await readdir(dir)).filter((f) => f.endsWith(".md") && f !== "README.md").sort();
  if (names.length === 0) throw new Error(`No policy documents (*.md) in ${dir}.`);
  return Promise.all(names.map(async (f) => ({ documentId: basename(f, ".md"), text: await readFile(join(dir, f), "utf8") })));
}

let client: pg.Client | undefined;
try {
  const files = await readPolicies(join("data", "policies", folder));
  const target = await companyDatabaseUrl(sharedUrl, orgId);
  console.log(`Loading ${folder} for company ${orgId} into ${new URL(target).hostname} with ${model}`);
  client = new pg.Client({ connectionString: target });
  client.on("error", (error) => console.error("Postgres connection error", error));
  await client.connect();

  const result = await loadPolicies(client, orgId, files, embedAll, model);
  for (const d of result.documents) console.log(`  ${d.documentId}: "${d.title}", ${d.passages} passages`);
  if (result.products === 0) {
    console.warn(`  No product descriptions for ${orgId} yet (npm run db:seed -- ${orgId} copies the demo products).`);
  } else {
    console.log(`  ${result.products} product descriptions`);
  }
  console.log("Done.");
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
} finally {
  await client?.end();
}
