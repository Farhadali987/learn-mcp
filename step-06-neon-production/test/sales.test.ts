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

describe("Step 06: Production data access on Neon", () => {
  it("keeps Better Auth on D1 for sign-in, resolving the company from the token only", () => {
    expect(authContent).toContain("better-auth");
    expect(authContent).toContain("AUTH_DB");
    expect(content).toContain("getSession");
    // No tool input may carry a company or user ID.
    expect(content).not.toMatch(/orgId:\s*z\./);
    expect(content).not.toMatch(/userId:\s*z\./);
  });

  it("reaches Neon through the Hyperdrive pool, not a connection per request", () => {
    expect(neonContent).toContain("HYPERDRIVE");
    expect(neonContent).toMatch(/Pool/);
    // Query caching is a config-time decision (hyperdrive.json), not a pool flag.
    const hyperdriveRequest = readFileSync(resolve(root, "hyperdrive.json"), "utf-8");
    expect(JSON.parse(hyperdriveRequest)).toMatchObject({ caching: { disabled: true } });
  });

  it("sets the company per transaction with set_config(..., true) — one company per transaction", () => {
    expect(tenantContent).toMatch(/set_config\('app\.tenant_id', \$1, true\)/);
    expect(tenantContent).toMatch(/BEGIN/);
    expect(tenantContent).toMatch(/COMMIT/);
    expect(tenantContent).toMatch(/ROLLBACK/);
    // Every tool query in index.ts runs inside forTenant.
    const forTenantCalls = (content.match(/forTenant\(pool, orgId/g) || []).length;
    expect(forTenantCalls).toBeGreaterThanOrEqual(5);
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
    // The write happens inside forTenant (one transaction: header + all lines).
    const createBlock = content.slice(content.indexOf('"create_order"'));
    expect(createBlock).toContain("forTenant(pool, orgId");
    // The price copied on purpose, as designed in step 5.
    expect(createBlock).toMatch(/p\.price|prod\.rows\[0\]\.price/);
    // The write is NOT marked read-only.
    expect(createBlock).toMatch(/readOnlyHint:\s*false/);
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

  it("migrations create org_id-keyed 3NF tables", () => {
    for (const t of ["customers", "categories", "products", "orders", "order_items"]) {
      expect(migration002).toContain(t);
    }
    expect(migration002).toMatch(/PRIMARY KEY \(org_id, customer_id\)/);
    expect(migration002).toMatch(/PRIMARY KEY \(org_id, order_id, item_no\)/);
  });
});
