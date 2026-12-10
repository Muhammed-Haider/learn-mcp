-- 0005: THE CONNECTOR ROLE, the only role the deployed Worker uses
--
-- Two roles from now on:
-- - the owner (neondb_owner) runs migrations and seed scripts from your
--   laptop. It owns the tables and can change the schema.
-- - stockroom_app is what the Worker logs in as, through Hyperdrive. It can
--   read the business tables and add orders, and nothing else: it can't
--   create, alter or drop a table, can't TRUNCATE, can't UPDATE or DELETE,
--   and can't read schema_migrations.
--
-- Why it's made here in SQL and not in the Neon console: a role made in the
-- console, the API or `neonctl roles create` joins neon_superuser and gets
-- BYPASSRLS, which skips every row-level security policy (step 06, part 5).
-- A role made with CREATE ROLE gets only what we grant below.
-- test/roles.test.ts fails if this role can ever bypass row-level security.
--
-- NOLOGIN for now, because a password must never sit in a committed file.
-- `npm run db:app-password` turns on LOGIN with a password from your .env.

DO $$
BEGIN
  -- Roles live in the branch, not in one database, and a child branch copies
  -- them, so the role may already exist (on a branch made from step-06, it
  -- was made by this same file). Every "NO" is the default already; it is
  -- spelled out so a reader sees what the role can't do. The owner isn't a
  -- superuser, so it may not ALTER these later, only set them here.
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    CREATE ROLE stockroom_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
END
$$;

-- The business tables: read all five, add orders and their lines. No UPDATE,
-- DELETE or TRUNCATE (row-level security doesn't even apply to TRUNCATE).
-- Inserting into an identity column needs no right on its sequence.
GRANT USAGE ON SCHEMA public TO stockroom_app;
GRANT SELECT ON categories, customers, products, orders, order_items TO stockroom_app;
GRANT INSERT ON orders, order_items TO stockroom_app;

-- compare_designs shows the step 05 spreadsheet next to the normalized
-- tables. staging.flat_sales is that shared sample import, which belongs to
-- no company, so reading it is safe. The other staging tables aren't granted,
-- because no tool needs them.
GRANT USAGE ON SCHEMA staging TO stockroom_app;
GRANT SELECT ON staging.flat_sales TO stockroom_app;

-- Postgres 15 and later already stop ordinary roles creating tables in
-- public; saying it again makes the rule visible and survives an old default.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
