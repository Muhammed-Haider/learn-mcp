-- 0012: WHICH DRAFT AN ORDER CAME FROM (step 11, Durable Objects)
--
-- submit_draft saves the order here, then clears the draft in the user's
-- Durable Object. Those are two systems, so no transaction covers both: if the
-- connection drops in between, the order is saved but the draft is still
-- there, and submitting again would record the same order twice.
--
-- So the order remembers its draft's id. A second submit finds the first
-- order and returns it, and the UNIQUE constraint makes a duplicate
-- impossible even if two submits run at the same moment.
--
-- NULL for orders that never were a draft (create_order, the demo data).
-- Postgres treats NULLs as different from each other, so any number of those
-- may exist. The company is in the key, as in every key.
--
-- Row-level security (0006) and the connector role's SELECT and INSERT on
-- orders (0005) are for the whole table, so they cover the new column too.

ALTER TABLE orders ADD COLUMN draft_id uuid;
ALTER TABLE orders ADD CONSTRAINT orders_org_id_draft_id_key UNIQUE (org_id, draft_id);
