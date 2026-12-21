-- 0010: VECTOR INDEXES (HNSW) for search by meaning (book lessons 19.13 to 19.16)
--
-- Without an index, a search compares the question with every passage of the
-- company (an exact scan). That is exact and, at a few dozen passages, fast:
-- npm run db:explain shows the planner still picks a sequential scan here.
-- An HNSW index (a graph of near neighbours) finds the nearest rows without
-- reading them all, so it starts to matter at many thousands of passages,
-- at the cost of exactness (it can miss a true neighbour) and of storage.
--
-- Built now so the database is ready before it is big: Postgres decides per
-- query whether the index is worth using, so it does no harm while small.
--
-- vector_cosine_ops matches the <=> (cosine distance) operator the searches
-- use. An index on the wrong operator class is silently never used.
--
-- The company filter: the index holds every company's rows. On its own it
-- would take the 40 nearest rows of ANY company (hnsw.ef_search) and then
-- drop the other companies', returning too few, or none (lesson 19.13). The
-- searches set hnsw.iterative_scan = strict_order (src/search/search.ts), so
-- pgvector keeps walking the graph until it has enough of THIS company's
-- rows. Row-level security still decides which rows can be returned at all.

CREATE INDEX policy_passages_embedding_hnsw
  ON policy_passages USING hnsw (embedding vector_cosine_ops);

CREATE INDEX products_description_embedding_hnsw
  ON products USING hnsw (description_embedding vector_cosine_ops);
