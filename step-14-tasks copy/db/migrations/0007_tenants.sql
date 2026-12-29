-- 0007: THE TENANTS TABLE, which says where each company's data lives
--
-- One row per company: its tier and, for a dedicated company, the name of
-- the Worker's Hyperdrive binding that reaches its own database (see
-- TENANCY.md). The router (src/db/tenants.ts) reads it on every request.
--
-- Who may change what:
-- - The connector (the Worker) may read its own company's row, and may add
--   a row for its own company on its first call, but only on the shared
--   tier. It can never UPDATE or DELETE, so no request, however tricked,
--   can move a company to another database.
-- - Only the owner (npm run db:tenant, from your laptop) sets a company to
--   dedicated, before that company's first call.
--
-- This file runs in every tenant database, like every migration. Only the
-- shared database's copy is read; in a dedicated database it stays empty.

CREATE TABLE tenants (
  org_id     text PRIMARY KEY,
  tier       text NOT NULL DEFAULT 'shared' CHECK (tier IN ('shared', 'dedicated')),
  -- A Hyperdrive binding name in wrangler.jsonc, such as HYPERDRIVE_DEDICATED_1.
  db_binding text CHECK (db_binding ~ '^HYPERDRIVE_[A-Z0-9_]+$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  -- A shared company has no binding of its own; a dedicated one must have one.
  CONSTRAINT binding_matches_tier CHECK ((tier = 'shared') = (db_binding IS NULL))
);

ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenants FORCE ROW LEVEL SECURITY;

-- Read: only the company set for the transaction, like every business table.
CREATE POLICY tenant_read ON tenants FOR SELECT TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true));

-- Add: only the company set for the transaction, and only on the shared tier.
CREATE POLICY tenant_register_shared ON tenants FOR INSERT TO PUBLIC
  WITH CHECK (org_id = current_setting('app.tenant_id', true) AND tier = 'shared' AND db_binding IS NULL);

GRANT SELECT, INSERT ON tenants TO stockroom_app;
REVOKE TRUNCATE ON tenants FROM PUBLIC, CURRENT_USER;
