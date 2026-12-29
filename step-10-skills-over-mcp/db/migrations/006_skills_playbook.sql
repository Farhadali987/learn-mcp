-- Migration 006: per-company playbook settings that back the company-playbook
-- skill (Step 10, Skills over MCP).
--
-- The company-playbook skill is BUILT per request from this one row, so a
-- company's targets, terms and sign-off steps travel with the server and
-- are listed only to that company's own users (book lesson 20.11). The row
-- is RLS-protected exactly like the business tables: reads and writes run
-- inside forTenant with the company set per transaction, and the forced
-- policy makes a query for the wrong company see nothing.
--
-- What this table stores is DATA, not instructions: an admin writes the
-- settings through the admin-only update_company_playbook tool, and the
-- server renders them into the skill as a quoted block under a heading
-- that says so (book lesson 20.12 — company text must never become
-- instructions to the model).

CREATE TABLE IF NOT EXISTS company_playbooks (
  org_id         TEXT PRIMARY KEY,
  monthly_target NUMERIC(12, 2) NOT NULL DEFAULT 0 CHECK (monthly_target >= 0),
  product_terms  TEXT NOT NULL DEFAULT '' CHECK (char_length(product_terms) <= 1000),
  signoff_steps  JSONB NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(signoff_steps) = 'array'),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

COMMENT ON TABLE company_playbooks IS
'A company''s playbook settings (sales targets, product terms, sign-off steps), '
'served as DATA inside the company-playbook skill; RLS-protected like every '
'business table.';

-- Seed the two demo companies with DIFFERENT settings, so a cross-tenant
-- check can tell the two playbooks apart: if company B ever saw company A's
-- target or sign-off steps, the isolation failed.
INSERT INTO company_playbooks (org_id, monthly_target, product_terms, signoff_steps)
VALUES
  ('demo-org', 50000.00,
   'Standard terms: 30-day net payment; returns within 30 days for credit; quotes over 5,000 need a written PO.',
   '["Sales manager review", "Finance sign-off"]'),
  ('my-org', 30000.00,
   'Stricter terms: 14-day net payment; returns within 14 days; no quotes without an approved credit check.',
   '["Two-person review", "CFO sign-off"]')
ON CONFLICT (org_id) DO NOTHING;

ALTER TABLE company_playbooks ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_playbooks FORCE ROW LEVEL SECURITY;
CREATE POLICY company_playbooks_tenant ON company_playbooks
  FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The connector role reads and upserts this row through the playbook tools,
-- as it does company_settings (migration 004): no DELETE, no TRUNCATE, and
-- with no BYPASSRLS the forced policy still applies to the role.
GRANT SELECT, INSERT, UPDATE ON company_playbooks TO step10_connector;
