-- Migration 003: production data access — a least-privilege connector role and
-- forced row-level security on every business table.
--
-- Two roles, as book lessons 19.8/19.9/19.10 teach:
--   * the owner role (the Neon account user that ran migrations 001/002)
--     still runs migrations and seeds;
--   * a connector role the Worker connects as: it can read and write the
--     business rows but cannot change the schema, cannot TRUNCATE, and has
--     NO BYPASSRLS (rolbypassrls must be false — a role made in the Neon
--     console or API joins neon_superuser and gets BYPASSRLS, which skips
--     every policy, so the role is created HERE in a migration instead).
--
-- RLS:
--   * ENABLE + FORCE row level security on every business table. FORCE makes
--     the policies apply to the table's owner too; without it the owner would
--     see every company's rows.
--   * A policy for ALL roles whose USING clause compares org_id with
--     current_setting('app.tenant_id', true). The `true` means "missing_ok":
--     when no company is set for the transaction the setting is null, the
--     comparison is never true, and the query sees NO rows — failing closed.
--   * The same expression as WITH CHECK, so a write for another company's
--     rows is refused. (A policy with WITH CHECK (true) is a planted bug the
--     data matrix test in test/rls-data-matrix.test.ts must catch.)
--   * The company is set per transaction, never per session (lesson 19.9):
--     oneCompanyPerTransaction in src/tenant.ts calls
--     set_config('app.tenant_id', $1, true) as the first statement of the
--     tool's transaction, so a pooled connection can never carry one
--     company's setting into another company's request.
CREATE ROLE step08_connector WITH LOGIN NOBYPASSRLS;

GRANT USAGE ON SCHEMA public TO step08_connector;
GRANT SELECT, INSERT, UPDATE, DELETE ON customers, categories, products, orders, order_items
  TO step08_connector;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO step08_connector;
-- Deliberately no GRANT of TRUNCATE: row-level security does not apply to
-- TRUNCATE (lesson 19.10), so the least-privilege role simply can't do it.
-- The owner role keeps TRUNCATE for migration work on a branch.

-- Idempotency key: create_order retries return the original order instead of
-- inserting a duplicate. Unique per company so two companies can reuse a key.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS idempotency_key TEXT;
ALTER TABLE orders ADD CONSTRAINT orders_idempotency_key_unique
  UNIQUE (org_id, idempotency_key);

-- A query with no company set must see no rows: failing closed.
ALTER TABLE customers      ENABLE ROW LEVEL SECURITY;
ALTER TABLE categories     ENABLE ROW LEVEL SECURITY;
ALTER TABLE products       ENABLE ROW LEVEL SECURITY;
ALTER TABLE orders         ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_items    ENABLE ROW LEVEL SECURITY;

ALTER TABLE customers      FORCE ROW LEVEL SECURITY;
ALTER TABLE categories     FORCE ROW LEVEL SECURITY;
ALTER TABLE products       FORCE ROW LEVEL SECURITY;
ALTER TABLE orders         FORCE ROW LEVEL SECURITY;
ALTER TABLE order_items    FORCE ROW LEVEL SECURITY;

-- One policy per table, for all roles, USING and WITH CHECK on the same
-- expression. Seed and migration scripts that run as the owner set the
-- company the same way (they use the same forTenant-style helper or a
-- session-level set_config for the seed's orgs only).
CREATE POLICY customers_tenant   ON customers   FOR ALL TO PUBLIC USING (org_id = current_setting('app.tenant_id', true)) WITH CHECK (org_id = current_setting('app.tenant_id', true));
CREATE POLICY categories_tenant  ON categories  FOR ALL TO PUBLIC USING (org_id = current_setting('app.tenant_id', true)) WITH CHECK (org_id = current_setting('app.tenant_id', true));
CREATE POLICY products_tenant    ON products    FOR ALL TO PUBLIC USING (org_id = current_setting('app.tenant_id', true)) WITH CHECK (org_id = current_setting('app.tenant_id', true));
CREATE POLICY orders_tenant      ON orders      FOR ALL TO PUBLIC USING (org_id = current_setting('app.tenant_id', true)) WITH CHECK (org_id = current_setting('app.tenant_id', true));
CREATE POLICY order_items_tenant ON order_items FOR ALL TO PUBLIC USING (org_id = current_setting('app.tenant_id', true)) WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Gap closure from lesson 19.10, checked by test/rls-data-matrix.test.ts:
--  * no SECURITY DEFINER function exists in this schema (a DEFINER function
--    runs as its owner and would skip the caller's policies);
--  * no view exists that the connector reads (a plain view runs with the
--    owner's rights — only security_invoker views inherit the caller's RLS);
--  * no TRUNCATE right on the connector role (above).
-- The test asserts all three against the live branch before trusting RLS.
