-- 0011: EACH COMPANY'S PLAYBOOK (step 10, Skills over MCP)
--
-- The data behind the company-playbook skill: the company's monthly revenue
-- target, its product terms and its sign-off steps, set by its admins with
-- update_company_playbook. Stored as plain data, one row per company, and
-- rendered into the skill as quoted data, never as instructions to the model.
--
-- Read with the company set, like every business table, and cached in
-- Workers KV under org:<orgId>:playbook. No row means no playbook yet, and
-- the skill isn't offered to that company: no shared default row, so one
-- company never quietly gets another's playbook.
--
-- The limits are checked here as well as in the tool's schema, so a bug in
-- the tool can't store a playbook too large for the skill.

CREATE TABLE company_playbook (
  org_id                 text PRIMARY KEY,
  -- In the company's currency (company_settings). NULL: no target set.
  monthly_revenue_target numeric(14, 2) CHECK (monthly_revenue_target >= 0),
  product_terms          text[] NOT NULL DEFAULT '{}' CHECK (cardinality(product_terms) <= 10),
  sign_off_steps         text[] NOT NULL DEFAULT '{}' CHECK (cardinality(sign_off_steps) <= 8),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  updated_by             text NOT NULL
);

-- FORCE, so even the table's owner is held to the policy unless it has
-- BYPASSRLS; the connector role never has (0005).
ALTER TABLE company_playbook ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_playbook FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON company_playbook FOR ALL TO PUBLIC
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The Worker reads and replaces its own company's row (an admin check in the
-- tool decides who may change it). No DELETE: a playbook is replaced, never
-- removed by a request. No TRUNCATE either, which row-level security doesn't
-- cover and would empty every company's playbook at once.
GRANT SELECT, INSERT, UPDATE ON company_playbook TO stockroom_app;
REVOKE TRUNCATE ON company_playbook FROM PUBLIC, CURRENT_USER;
