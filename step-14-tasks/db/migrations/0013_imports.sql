-- 0013: BULK IMPORTS (step 12, Queues)
--
-- bulk_import_orders records an import here, then puts the CSV's rows on the
-- queue. The queue consumer turns each row into an order, or into a row of
-- import_failed_rows that says why not.
--
-- Progress is COUNTED from those two places, never stored as a number: a
-- queue may deliver a message twice, and adding to a counter twice would make
-- it wrong. Counting the same rows twice gives the same answer.

-- 1. One row per import.
--
-- status:
--   sending   recorded here, but its messages may not all be on the queue yet
--   queued    every message is on the queue
--   refused   stopped, because the person who started it lost the right to
--             import (refused_reason says why)
--   replaced  every row failed, and the same file was imported again
--
-- Neon and the queue are two systems, so no transaction covers both. That is
-- why "sending" exists: if the Worker fails between the two, sending the same
-- file again finds this row and sends the messages again, under the same id.
CREATE TABLE imports (
  org_id         text NOT NULL,
  import_id      uuid NOT NULL DEFAULT gen_random_uuid(),
  -- The user from the verified token. The consumer re-checks this person's
  -- membership and role before it writes anything.
  started_by     text NOT NULL,
  file_hash      text NOT NULL,
  total_rows     integer NOT NULL CHECK (total_rows BETWEEN 1 AND 500),
  status         text NOT NULL DEFAULT 'sending' CHECK (status IN ('sending', 'queued', 'refused', 'replaced')),
  refused_reason text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  -- The company is in every key, as in every table.
  PRIMARY KEY (org_id, import_id)
);

-- One live import per file and company, so the same file sent twice (a model
-- retrying, a user asking again) can't record every order twice, even if both
-- calls run at the same moment. Partial: a refused or replaced import doesn't
-- stop the file from being imported again.
CREATE UNIQUE INDEX imports_live_file_key ON imports (org_id, file_hash) WHERE status IN ('sending', 'queued');

-- 2. The rows that couldn't become an order. The key makes a second delivery
-- of the same message harmless: a row can fail only once.
CREATE TABLE import_failed_rows (
  org_id    text NOT NULL,
  import_id uuid NOT NULL,
  -- The row's number in the spreadsheet: the header is row 1.
  row_no    integer NOT NULL CHECK (row_no >= 2),
  reason    text NOT NULL,
  PRIMARY KEY (org_id, import_id, row_no),
  FOREIGN KEY (org_id, import_id) REFERENCES imports (org_id, import_id)
);

-- 3. Which import and row an order came from. UNIQUE, so one row can never
-- become two orders. Both are NULL for every other order, and Postgres treats
-- NULLs as different from each other, so any number of those may exist.
ALTER TABLE orders ADD COLUMN import_id uuid;
ALTER TABLE orders ADD COLUMN import_row integer;
ALTER TABLE orders ADD CONSTRAINT orders_import_both_or_neither CHECK ((import_id IS NULL) = (import_row IS NULL));
ALTER TABLE orders ADD CONSTRAINT orders_org_id_import_row_key UNIQUE (org_id, import_id, import_row);
ALTER TABLE orders ADD CONSTRAINT orders_import_fkey FOREIGN KEY (org_id, import_id) REFERENCES imports (org_id, import_id);

-- 4. Row-level security, as in 0006. FORCE, so even the tables' owner is held
-- to it unless it has BYPASSRLS; the connector role never has (0005). The
-- policy on orders already covers its new columns.
ALTER TABLE imports            ENABLE ROW LEVEL SECURITY;
ALTER TABLE import_failed_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE imports            FORCE ROW LEVEL SECURITY;
ALTER TABLE import_failed_rows FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON imports FOR ALL TO PUBLIC
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
CREATE POLICY tenant_isolation ON import_failed_rows FOR ALL TO PUBLIC
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- 5. Only what the Worker needs. It may move an import's status on, but not
-- change who started it or which file it was, and it can delete nothing. No
-- TRUNCATE, which row-level security doesn't cover.
GRANT SELECT, INSERT ON imports, import_failed_rows TO stockroom_app;
GRANT UPDATE (status, refused_reason) ON imports TO stockroom_app;
REVOKE TRUNCATE ON imports, import_failed_rows FROM PUBLIC, CURRENT_USER;
