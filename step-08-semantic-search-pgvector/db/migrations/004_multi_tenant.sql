-- Migration 004: multi-tenant architecture (Step 7).
--
-- TENANCY.md is the decision record this migration encodes:
--   * shared tier — most companies: one Neon branch, shared tables, forced
--     row-level security (migration 003), the company set per transaction
--     (src/tenant.ts, lesson 19.9);
--   * enterprise tier — a company that pays for its own database: a
--     dedicated Neon database (or branch) with the SAME numbered
--     migrations applied to it, reached through its own Hyperdrive config
--     (binding HYPERDRIVE_DEDICATED). No tool knows which tier it is:
--     the tenant router (src/neon.ts) chooses the pool from the row in
--     this table.
--
-- What the table must NOT encode: a way for a tool to pick the company.
-- `database_binding` tells the ROUTER which pool to open; the company
-- still comes only from the verified token, and row-level security still
-- applies (even inside a dedicated database, the policies are on, so a
-- bug that sets the wrong company still fails closed).

CREATE TABLE IF NOT EXISTS tenants (
  org_id           TEXT PRIMARY KEY,
  tier             TEXT NOT NULL DEFAULT 'shared'
                   CHECK (tier IN ('shared', 'enterprise')),
  database_binding TEXT NOT NULL DEFAULT 'HYPERDRIVE'
                   CHECK (database_binding IN ('HYPERDRIVE', 'HYPERDRIVE_DEDICATED')),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

COMMENT ON TABLE tenants IS
'Isolation tier per company. Every business table is RLS-protected even in '
'a dedicated database; the tier only decides which pool the router opens.';

-- All ten rows of the bootcamp live under one company id by default; the
-- learner adds their enterprise company with UPDATE ... SET tier =
-- 'enterprise', database_binding = 'HYPERDRIVE_DEDICATED'.
INSERT INTO tenants (org_id, tier, database_binding) VALUES
  ('demo-org', 'shared', 'HYPERDRIVE'),
  ('my-org',   'shared', 'HYPERDRIVE')
ON CONFLICT (org_id) DO NOTHING;

-- Per-company settings (lesson 19.11: each company keeps its own rules
-- without per-company code). RLS-protected like everything else: a query
-- with the wrong company set sees nothing, and the cache in KV
-- (tenantKey(ctx, "settings") = org:<orgId>:settings) is cleared on write.
CREATE TABLE IF NOT EXISTS company_settings (
  org_id             TEXT PRIMARY KEY,
  currency           TEXT NOT NULL DEFAULT 'USD' CHECK (currency ~ '^[A-Z]{3}$'),
  fiscal_year_start  INT  NOT NULL DEFAULT 1 CHECK (fiscal_year_start BETWEEN 1 AND 12),
  sales_threshold    NUMERIC(12, 2) NOT NULL DEFAULT 1000.00 CHECK (sales_threshold >= 0),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO company_settings (org_id)
SELECT org_id FROM tenants ON CONFLICT (org_id) DO NOTHING;

ALTER TABLE company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY company_settings_tenant ON company_settings
  FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The settings tools (get_company_settings / update_company_settings) run as
-- the least-privilege connector role in BOTH databases, so it needs
-- read/write on company_settings (never DELETE, never TRUNCATE — the
-- same lesson 19.10 rule as the business tables).
GRANT SELECT, INSERT, UPDATE ON company_settings TO step08_connector;

-- The tenants table itself is NOT RLS-protected: it is the router's own
-- lookup, readable only by the migration/owner role, and it names no
-- business data. The connector role gets read access to it alone.
GRANT SELECT ON tenants TO step08_connector;
