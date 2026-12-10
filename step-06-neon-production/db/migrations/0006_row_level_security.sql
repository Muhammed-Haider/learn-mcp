-- 0006: ROW-LEVEL SECURITY on every business table (book lessons 19.8, 19.9)
--
-- Until now, only our own WHERE org_id = $1 kept companies apart. One query
-- that forgets it would show one company another's orders. From here on,
-- Postgres itself filters every row by the company set for the transaction:
--   forTenant() in src/db/client.ts runs
--     SELECT set_config('app.tenant_id', <company from the token>, true)
--   at the start of each tool call's transaction, and these policies compare
--   every row's org_id with it.
--
-- - ENABLE turns the policies on. FORCE applies them to the table's owner
--   too, so nobody is exempt by owning a table. (A role with BYPASSRLS still
--   is: Neon's neondb_owner has it, which is why the Worker never uses it.)
-- - USING decides which rows a query may see, update or delete.
-- - WITH CHECK decides which rows it may write: an INSERT for another company
--   fails, instead of quietly putting a row where its owner can't see it.
-- - The policy is for every role (TO PUBLIC), not only stockroom_app, so a
--   role added later is covered without anyone remembering to add it.
-- - Fails closed: current_setting(..., true) returns NULL (or '') when no
--   company is set, and org_id = NULL is never true, so a query outside
--   forTenant sees no rows at all instead of every company's.

ALTER TABLE categories  ENABLE ROW LEVEL SECURITY;
ALTER TABLE customers   ENABLE ROW LEVEL SECURITY;
ALTER TABLE products    ENABLE ROW LEVEL SECURITY;
ALTER TABLE orders      ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_items ENABLE ROW LEVEL SECURITY;

ALTER TABLE categories  FORCE ROW LEVEL SECURITY;
ALTER TABLE customers   FORCE ROW LEVEL SECURITY;
ALTER TABLE products    FORCE ROW LEVEL SECURITY;
ALTER TABLE orders      FORCE ROW LEVEL SECURITY;
ALTER TABLE order_items FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON categories FOR ALL TO PUBLIC
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
CREATE POLICY tenant_isolation ON customers FOR ALL TO PUBLIC
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
CREATE POLICY tenant_isolation ON products FOR ALL TO PUBLIC
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
CREATE POLICY tenant_isolation ON orders FOR ALL TO PUBLIC
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
CREATE POLICY tenant_isolation ON order_items FOR ALL TO PUBLIC
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Row-level security doesn't apply to TRUNCATE at all: it empties a table
-- for every company at once. The connector never had the right (0005); take
-- it from the owner too, so a stray script can't wipe every company's sales.
-- (The owner could grant it back on purpose; it can't happen by accident.)
REVOKE TRUNCATE ON categories, customers, products, orders, order_items FROM PUBLIC, CURRENT_USER;
