import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, "..");

const content = readFileSync(resolve(root, "src/index.ts"), "utf-8");
const authContent = readFileSync(resolve(root, "src/auth.ts"), "utf-8");
const tenantContent = readFileSync(resolve(root, "src/tenant.ts"), "utf-8");
const neonContent = readFileSync(resolve(root, "src/neon.ts"), "utf-8");
const migration002 = readFileSync(resolve(root, "db/migrations/002_normalized_sales.sql"), "utf-8");

describe("Step 08: semantic search on the multi-tenant production server", () => {
  it("keeps Better Auth on D1 for sign-in, resolving the company from the token only", () => {
    expect(authContent).toContain("better-auth");
    expect(authContent).toContain("AUTH_DB");
    expect(content).toContain("getSession");
    // No tool input may carry a company or user ID.
    expect(content).not.toMatch(/orgId:\s*z\./);
    expect(content).not.toMatch(/userId:\s*z\./);
    // Step 7: membership and role are re-checked against the database on
    // every request, so a removed member loses access on the next call
    // (lesson 18.14) — not just when the token expires.
    expect(content).toMatch(/FROM member WHERE organizationId = \? AND userId = \?/);
  });

  it("reaches Neon through the tenant router: one shared and one dedicated Hyperdrive pool, both with caching disabled", () => {
    expect(neonContent).toContain("HYPERDRIVE");
    expect(neonContent).toMatch(/Pool/);
    expect(neonContent).toContain("HYPERDRIVE_DEDICATED");
    // The tier lookup comes from the tenants table, cached per Worker.
    expect(neonContent).toMatch(/FROM tenants/);
    // Query caching is a config-time decision (both hyperdrive request files).
    const sharedRequest = readFileSync(resolve(root, "hyperdrive.json"), "utf-8");
    expect(JSON.parse(sharedRequest)).toMatchObject({ caching: { disabled: true } });
    const dedicatedRequest = readFileSync(resolve(root, "hyperdrive-dedicated.json"), "utf-8");
    expect(JSON.parse(dedicatedRequest)).toMatchObject({ caching: { disabled: true } });
  });

  it("resolves the FULL tenant context { orgId, userId, role, tier } once per request", () => {
    // The router hands the tier to the context; tools never pick a tier
    // themselves (TENANCY.md, practice question 13).
    expect(content).toMatch(/context: TenantContext/);
    expect(neonContent).toMatch(/tier === "enterprise" \? getDedicatedPool/);
    // A new company with no tenants row defaults to the shared tier.
    expect(neonContent).toMatch(/\?\? "shared"/);
  });

  it("sets the company per transaction with set_config(..., true) — one company per transaction", () => {
    expect(tenantContent).toMatch(/set_config\('app\.tenant_id', \$1, true\)/);
    expect(tenantContent).toMatch(/BEGIN/);
    expect(tenantContent).toMatch(/COMMIT/);
    expect(tenantContent).toMatch(/ROLLBACK/);
    // Every tool query in index.ts runs inside forTenant, and forTenant is
    // reached THROUGH the tenant router (withPool), whatever tier the
    // company is on: the six carried-over queries plus the two settings tools.
    const withPoolCalls = (content.match(/withPool\(\(pool\)/g) || []).length;
    expect(withPoolCalls).toBeGreaterThanOrEqual(8);
    // No query may reach forTenant without going through the router first.
    expect(content).not.toMatch(/await forTenant\(pool, orgId/);
  });

  it("builds tenant-scoped names with the tenant helpers, never from tool input", () => {
    expect(tenantContent).toMatch(/org:\$\{ctx\.orgId\}/);
    // KV settings keys start with the company (lesson 18.12).
    expect(content).toMatch(/tenantKey\(ctx, "settings"\)/);
    // The envelope type for later background work (steps 12 to 16).
    expect(tenantContent).toMatch(/orgId: string;/);
  });

  it("adds the production list and summary tools with cursor pagination", () => {
    expect(content).toContain('"list_orders"');
    expect(content).toContain('"get_sales_summary"');
    expect(content).toMatch(/next_cursor/);
    expect(content).toMatch(/LIMIT \$?\{?limit/);
  });

  it("adds a transactional, validated write tool that copies the current catalog price", () => {
    expect(content).toContain('"create_order"');
    // Strict input validation.
    expect(content).toMatch(/z\.object/);
    expect(content).toMatch(/min\(1\)/);
    // The write happens inside forTenant (one transaction: header + all lines),
    // through the tenant router.
    const createBlock = content.slice(content.indexOf('"create_order"'));
    expect(createBlock).toContain("withPool((pool) => forTenant(pool, orgId");
    // The price copied on purpose, as designed in step 5.
    expect(createBlock).toMatch(/prod\.rows\[0\]\.price/);
    // The write is NOT marked read-only.
    expect(createBlock).toMatch(/readOnlyHint:\s*false/);
  });

  it("adds the five company tools, each guarded by a role check that returns a clear refusal for members", () => {
    for (const t of ["list_my_companies", "get_company_settings", "update_company_settings", "invite_member", "remove_member"]) {
      expect(content).toContain(`"${t}"`);
    }
    // The admin-only writes refuse non-admins BEFORE touching the database.
    const updateBlock = content.slice(content.indexOf('"update_company_settings"'));
    expect(updateBlock).toMatch(/role !== "admin"/);
    expect(updateBlock).toMatch(/FORBIDDEN/);
    // update clears the KV cache under the company-scoped key, so a stale
    // entry can never serve the next reader.
    expect(updateBlock).toMatch(/COMPANY\.delete\(cacheKey\)/);
    // Members are identified by verified email, never by a user id: no tool
    // input may carry a company or user id.
    const removeBlock = content.slice(content.indexOf('"remove_member"'));
    expect(removeBlock).not.toMatch(/target_user_id/);
    expect(removeBlock).toMatch(/emailVerified = 1/);
    // No switch_company tool: the company comes from the token, chosen when
    // the user connects.
    expect(content).not.toContain('"switch_company"');
  });

  it("keeps the step-5 read-only tools, with fixed parameterized SQL — no model SQL, no interpolation", () => {
    for (const t of ["describe_schema", "answer_business_question", "compare_designs"]) {
      expect(content).toContain(`"${t}"`);
    }
    // Parameterized: $1 placeholders, and the tenant filter is a parameter
    // ($1) or RLS — never a string-interpolated org id inside a query.
    expect(content).toMatch(/o\.org_id = \$1/);
    expect(content).not.toMatch(/org_id = \\\$\{orgId\}/);
    expect(content).not.toMatch(/execSQL/i);
  });

  it("runs the ten named questions with fixed, parameterized SQL", () => {
    const keys = [
      "monthly_revenue",
      "top_products",
      "best_customers",
      "revenue_by_category",
      "orders_this_month",
      "average_order_value",
      "low_stock_items",
      "category_monthly_trend",
      "price_changes",
      "customer_city_check",
    ];
    for (const key of keys) expect(content).toContain(`"${key}"`);
    expect(content).toMatch(/z\.enum/);
  });

  it("applies the SAME numbered migrations to every tenant database", () => {
    const migrateAll = readFileSync(resolve(root, "db/migrate-all.mjs"), "utf-8");
    expect(migrateAll).toMatch(/NEON_DATABASE_URL_DEDICATED/);
    const runner = readFileSync(resolve(root, "db/migrate.mjs"), "utf-8");
    expect(runner).toMatch(/export async function migrate/);
    const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf-8"));
    expect(pkg.scripts).toHaveProperty("db:migrate-all");
  });

  it("migrations create org_id-keyed 3NF tables and the tenant router tables", () => {
    for (const t of ["customers", "categories", "products", "orders", "order_items"]) {
      expect(migration002).toContain(t);
    }
    expect(migration002).toMatch(/PRIMARY KEY \(org_id, customer_id\)/);
    expect(migration002).toMatch(/PRIMARY KEY \(org_id, order_id, item_no\)/);
    const migration004 = readFileSync(resolve(root, "db/migrations/004_multi_tenant.sql"), "utf-8");
    expect(migration004).toMatch(/CREATE TABLE IF NOT EXISTS tenants/);
    expect(migration004).toMatch(/tier.*IN \('shared', 'enterprise'\)/s);
    // company_settings is RLS-protected like every other business table.
    expect(migration004).toMatch(/ALTER TABLE company_settings FORCE ROW LEVEL SECURITY/);
  });
});
