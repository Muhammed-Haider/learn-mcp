-- 0008: EACH COMPANY'S OWN SETTINGS (book lesson 19.11)
--
-- One row per company: the rules the same code applies differently for each
-- company, without per-company code. Read with the company set, like every
-- business table, and cached in Workers KV under org:<orgId>:settings.
--
-- No shared default row: a company with no row has no settings yet, and the
-- tools say so instead of quietly applying someone else's.

CREATE TABLE company_settings (
  org_id                  text PRIMARY KEY,
  currency                char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  fiscal_year_start_month smallint NOT NULL CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  -- Orders at or above this value need attention (approval, a call).
  sales_threshold         numeric(14, 2) NOT NULL CHECK (sales_threshold >= 0),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  updated_by              text NOT NULL
);

ALTER TABLE company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON company_settings FOR ALL TO PUBLIC
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The Worker reads and changes its own company's row (an admin check in the
-- tool decides who may change it). No DELETE: a company's settings are
-- changed, never removed by a request.
GRANT SELECT, INSERT, UPDATE ON company_settings TO stockroom_app;
REVOKE TRUNCATE ON company_settings FROM PUBLIC, CURRENT_USER;
