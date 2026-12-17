# Step 08 notes

Live server: https://learn-mcp-step-08.iamhaider072.workers.dev/mcp

Project defence video: to follow (it will be added in my next update to this step)

## What I built

- **Passages with embeddings on Neon** (migration `0009_search_by_meaning.sql`). Each policy document is split into one passage per numbered rule, stored with its document, line and a 1,024-number `bge-m3` embedding. `policy_documents` and `policy_passages` carry `org_id` in every key, under forced row-level security (`USING` and `WITH CHECK`), in the shared database and in the dedicated one.
- **Three tools.** `search_sales_policy` returns the top 3 passages with document, title and line to cite, or abstains below the threshold. `find_products` searches product descriptions by meaning. `add_policy_document` (admin only) replaces a document and its passages in one transaction.
- **Two embedders.** `bge-m3` on Workers AI (the `AI` binding in the Worker, the REST API from scripts), and a deterministic test embedder (`test-lexicon-v1`) so tests and CI need no network. Each embedding records its model, and a search never compares vectors from two models.
- **Loading data.** `npm run embed -- <company-id> <folder>` loads `data/policies/company-a` (shared tier) or `company-b` (dedicated tier) into that company's own database.
- **HNSW indexes** (migration `0010_vector_indexes.sql`) on passages and products, with `hnsw.iterative_scan = strict_order` so a filtered search keeps going until it has enough rows of the caller's company.

## Retrieval eval

`evals/retrieval.json` has 12 questions: per company, five the policies answer (with the expected document and line) and one off-topic question that must abstain.

| Run | Model | Found in top 3 | Correct abstentions |
| --- | --- | --- | --- |
| `npm run eval:retrieval` (11 Dec 2026) | `@cf/baai/bge-m3` | 10/10 | 2/2 |
| CI: `test/retrieval.test.ts` in `npm test` | `test-lexicon-v1` | 10/10 | 2/2 |

CI fails if either number drops below the baseline in `evals/retrieval.json`.

**Threshold chosen: 0.55** for policies (0.5 for products). Every threshold above 0.476 (the best off-topic score, "annual leave") and up to 0.669 (the lowest right answer, "fee for an unopened TV") gets all 12 right. The first guess of 0.5 was only 0.024 above the off-topic score, so I moved it near the middle. Products stay at 0.5 because short product-code queries scored about 0.545.

**Hybrid search: not added.** For three product-code questions ("10000mAh", "USB-C 1m", "20W"), search by meaning ranked the right product first every time, the same as search by words, so a word index would add nothing yet.

## Index and cost (`npm run db:explain`)

| Size | Plan | Time |
| --- | --- | --- |
| 16 passages (one company today) | Sequential scan, index not used | 0.23 ms |
| 5,000 passages, index allowed | HNSW index scan (12 rows filtered out) | 0.95 ms |
| 5,000 passages, exact scan | Sequential scan | 32.6 ms |

The index starts to matter at a few thousand passages per database. Below that, the exact scan is fast and never misses.

**Cost per 1,000 passages:**
- Storage, measured: 13.3 MB (5.7 KB per passage in the table, 8.0 KB in the HNSW index). That is about $0.005 a month at Neon's $0.35 per GB-month, and the Free plan's 1 GB holds about 75,000 passages.
- Embedding: about 40 tokens a rule, so about 40,000 tokens, or $0.0005 at bge-m3's $0.012 per million tokens (about 45 neurons, well inside the free 10,000 neurons a day).

Sources: [Workers AI pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/), [Neon pricing](https://neon.com/pricing).

## Tested live (16 Dec 2026)

Company A (Claude, shared tier) and company B (ChatGPT, dedicated tier).

| Question | Company A | Company B |
| --- | --- | --- |
| "A first-time buyer wants 15% off their order. Am I allowed to give that?" | No: at most 10% on a first order (Discount policy, line 7) | No: no discount on a first order (Discount policy, line 7) |
| "What's the office Wi-Fi password?" | Abstains | Abstains |
| "Something to charge my phone while camping with no socket" | Power Bank 10000mAh | Power Bank 10000mAh |

Screenshots: `claude.png`, `claude2.png`, `claude3.png`, `chatgpt.png`, `chatgpt2.png`.

## Tenant isolation

Passages and embeddings live on the same row as `org_id`, under forced row-level security, so a vector search can only ever see the caller's company. `test/search.test.ts` and `test/tenancy/cross-tenant.test.ts` load a secret rule for company B and ask for it from company A in B's own words: A never gets it (30 of 30 search, retrieval and cross-tenant tests pass).

## Reflection

- **What I learned:** How search by meaning works: it finds the right rule even when the question uses different words.
- **What was hard and how I got past it:** Making sure it gives correct answers, not just close matches. I measured it with a 12-question eval and raised the threshold to 0.55, so it says "not covered" instead of guessing.
- **What I will learn next on my own:** When combining search by words with search by meaning (hybrid search) really helps, by testing it on product codes and names.
