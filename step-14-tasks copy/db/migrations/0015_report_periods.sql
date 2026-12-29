-- 0015: REPORT PERIODS, CONFIRMATION AND CANCELLING (step 14, MCP Tasks)
--
-- A report can cover any run of months, a long one waits for the user's
-- "yes" before it is built, and an unfinished one can be cancelled.

-- 1. The period: month_count months, from first_month of `year`. The defaults
-- are the whole calendar year, which is what every report so far covers, so
-- they also fill in the existing rows.
ALTER TABLE reports
  ADD COLUMN first_month  integer NOT NULL DEFAULT 1  CHECK (first_month BETWEEN 1 AND 12),
  ADD COLUMN month_count  integer NOT NULL DEFAULT 12 CHECK (month_count BETWEEN 1 AND 60),
  -- 2. Progress: how many orders the report covers, and how many of them are
  -- read. Null until check-start has counted them.
  ADD COLUMN order_count  integer,
  ADD COLUMN orders_read  integer NOT NULL DEFAULT 0,
  -- 3. The user's answer to "this is a long period, make it?". Saved here
  -- before the Workflow is woken, so an answer can't get lost on the way.
  ADD COLUMN answer       text CHECK (answer IN ('accepted', 'declined')),
  ADD COLUMN answered_by  text,
  ADD COLUMN answered_at  timestamptz,
  ADD CONSTRAINT reports_answer_complete CHECK ((answer IS NULL) = (answered_by IS NULL) AND (answer IS NULL) = (answered_at IS NULL));

-- 4. Two more statuses:
--   awaiting_input     long period: waiting for the user to confirm it
--   cancelled          the user cancelled it, said no or didn't answer, or was
--                      removed from the company while it waited
ALTER TABLE reports DROP CONSTRAINT reports_status_check;
ALTER TABLE reports ADD CONSTRAINT reports_status_check
  CHECK (status IN ('running', 'awaiting_input', 'awaiting_approval', 'published', 'refused', 'expired', 'failed', 'cancelled'));
ALTER TABLE reports DROP CONSTRAINT reports_ended_has_reason;
ALTER TABLE reports ADD CONSTRAINT reports_ended_has_reason
  CHECK (status NOT IN ('refused', 'expired', 'failed', 'cancelled') OR end_reason IS NOT NULL);

-- 5. One unfinished report per person and PERIOD, instead of per year.
DROP INDEX reports_unfinished_key;
CREATE UNIQUE INDEX reports_unfinished_key ON reports (org_id, started_by, year, first_month, month_count)
  WHERE status IN ('running', 'awaiting_input', 'awaiting_approval');

-- 6. The Worker may fill these in, but not change the period. Row-level
-- security, forced in 0014, covers new columns too.
GRANT UPDATE (order_count, orders_read, answer, answered_by, answered_at) ON reports TO stockroom_app;
