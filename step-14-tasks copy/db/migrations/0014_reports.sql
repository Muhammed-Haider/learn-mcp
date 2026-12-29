-- 0014: SALES REPORTS (step 13, Cloudflare Workflows)
--
-- One row per run of the generate_sales_report Workflow. report_id is also the
-- Workflow instance's ID, so the row and the run always find each other.
--
-- The status lives here, not only in Cloudflare: Cloudflare can't say which
-- step a run is on, it deletes finished runs after 3 days on the free plan, and
-- it knows nothing about companies. Row-level security does.

-- 1. status:
--   running            the Workflow is working, or is about to start
--   awaiting_approval  the draft is saved and an admin must approve it
--   published          approved: everyone in the company may read it
--   refused            stopped, because someone had lost the right to do this
--   expired            nobody approved it in time
--   failed             a step kept failing, or there was nothing to report on
CREATE TABLE reports (
  org_id           text NOT NULL,
  report_id        uuid NOT NULL DEFAULT gen_random_uuid(),
  -- The user from the verified token: whose report this is. The Workflow
  -- checks this person's membership again before it saves anything.
  started_by       text NOT NULL,
  year             integer NOT NULL CHECK (year BETWEEN 2000 AND 2100),
  status           text NOT NULL DEFAULT 'running'
                   CHECK (status IN ('running', 'awaiting_approval', 'published', 'refused', 'expired', 'failed')),
  -- The step the run is on, by the Workflow's own step names.
  current_step     text NOT NULL DEFAULT 'check-start',
  -- The newest order when the run started. Later orders have higher ids and
  -- are left out, so the totals can't shift while the pages are being read.
  up_to_order_id   bigint,
  summary          jsonb,
  -- Why it was refused, expired or failed, in words fit to show the user.
  end_reason       text,
  approved_by      text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  -- The company is in every key, as in every table.
  PRIMARY KEY (org_id, report_id),
  -- What each status promises, so no bug can publish an empty or unapproved
  -- report, or end one without saying why.
  CONSTRAINT reports_draft_has_summary  CHECK (status NOT IN ('awaiting_approval', 'published') OR summary IS NOT NULL),
  CONSTRAINT reports_published_approved CHECK (status <> 'published' OR approved_by IS NOT NULL),
  CONSTRAINT reports_ended_has_reason   CHECK (status NOT IN ('refused', 'expired', 'failed') OR end_reason IS NOT NULL)
);

-- One unfinished report per person and year, so a model that asks twice can't
-- start the same work twice, even at the same moment. Partial: a finished
-- report doesn't stop a new one.
CREATE UNIQUE INDEX reports_unfinished_key ON reports (org_id, started_by, year)
  WHERE status IN ('running', 'awaiting_approval');

-- 2. Row-level security, as in 0006 and 0013.
ALTER TABLE reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE reports FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON reports FOR ALL TO PUBLIC
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- 3. Only what the Worker needs. It may move a report on, but not change whose
-- it is or which year it covers, and it can delete nothing.
GRANT SELECT, INSERT ON reports TO stockroom_app;
GRANT UPDATE (status, current_step, up_to_order_id, summary, end_reason, approved_by, updated_at) ON reports TO stockroom_app;
REVOKE TRUNCATE ON reports FROM PUBLIC, CURRENT_USER;
