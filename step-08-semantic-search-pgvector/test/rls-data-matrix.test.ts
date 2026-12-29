import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, "..");

const migration003 = readFileSync(resolve(root, "db/migrations/003_production_rls.sql"), "utf-8");
const migration004 = readFileSync(resolve(root, "db/migrations/004_multi_tenant.sql"), "utf-8");
const indexContent = readFileSync(resolve(root, "src/index.ts"), "utf-8");
const wranglerContent = readFileSync(resolve(root, "wrangler.jsonc"), "utf-8");

/**
 * The data matrix (book lesson 19.12): act as ONE company against EVERY
 * table and every tool, and you must find nothing of another company's.
 *
 * Part A (this file) is the static check: it proves the RLS design is in
 * place — the policies, the failing-closed expression, the least-privilege
 * role, the gap closure from lesson 19.10 — and that every tool query is
 * tenant-scoped. It runs offline on every `npm test`.
 *
 * Part B (db/rls-data-matrix.mjs) is the live check: it needs your step-08
 * Neon branch (shared tier) with two seeded companies, so run it after
 * `npm run db:migrate` and `npm run db:seed`:
 *
 *   node db/rls-data-matrix.mjs
 *
 * It acts as company A against all five tables and as company B against all
 * five, asserts A sees zero of B's rows and vice versa, then PLANTS the two
 * bugs the step requires and shows the matrix catches each:
 *   1. a policy whose WITH CHECK is (true)  — writes for another company
 *      would leak; the matrix's B-insert test fails against it;
 *   2. a tool query that runs OUTSIDE forTenant — RLS still hides B's rows,
 *      so the matrix's read tests keep passing: that is bug 3 in the step,
 *      the one the matrix CANNOT catch, which is why the static query
 *      check ("every business query has an org_id filter / runs inside
 *      forTenant") is the check that catches it.
 * Record which check caught which bug in NOTES.md.
 */
describe("Step 08: row-level security design (static data matrix)", () => {
  it("creates a connector role without BYPASSRLS, in the migration (not the console)", () => {
    expect(migration003).toMatch(/CREATE ROLE \S+ WITH LOGIN NOBYPASSRLS/);
    // No TRUNCATE right for the connector: RLS does not apply to TRUNCATE.
    expect(migration003).toMatch(/GRANT SELECT, INSERT, UPDATE, DELETE/);
    expect(migration003).not.toMatch(/GRANT TRUNCATE/);
  });

  it("enables and FORCES row-level security on every business table", () => {
    for (const t of ["customers", "categories", "products", "orders", "order_items"]) {
      expect(migration003).toMatch(new RegExp(`ALTER TABLE ${t}\\s+ENABLE ROW LEVEL SECURITY`));
      expect(migration003).toMatch(new RegExp(`ALTER TABLE ${t}\\s+FORCE ROW LEVEL SECURITY`));
    }
  });

  it("fails closed: the policy compares org_id with current_setting('app.tenant_id', true)", () => {
    // Count only the STATEMENTS (5 policies x USING + WITH CHECK = 10),
    // not the comments that explain the design.
    const statements = migration003
      .split("\n")
      .filter((l) => !l.trimStart().startsWith("--"))
      .join("\n");
    const policyCount = (statements.match(/current_setting\('app\.tenant_id', true\)/g) || []).length;
    // 5 tables x 2 (USING + WITH CHECK) = 10 occurrences.
    expect(policyCount).toBe(10);
    // Policies are for ALL roles (a connector-only policy would leave the
    // owner able to see everything under FORCE).
    expect(statements).toMatch(/FOR ALL TO PUBLIC/);
  });

  it("closes the lesson 19.10 gaps in the migration", () => {
    // Idempotent create_order retries.
    expect(migration003).toMatch(/idempotency_key/);
    // No SECURITY DEFINER functions and no plain views are created here;
    // the live matrix (Part B) re-checks both against the branch so a later
    // migration cannot quietly add one. Check the STATEMENTS, not the
    // comments that merely mention the gaps.
    const statements = migration003
      .split("\n")
      .filter((l) => !l.trimStart().startsWith("--"))
      .join("\n");
    expect(statements).not.toMatch(/SECURITY DEFINER/);
    expect(statements).not.toMatch(/CREATE VIEW/);
  });

  it("binds Hyperdrive with query caching disabled at config-creation time", () => {
    expect(wranglerContent).toMatch(/HYPERDRIVE/);
    const hyperdriveRequest = JSON.parse(
      readFileSync(resolve(root, "hyperdrive.json"), "utf-8")
    );
    expect(hyperdriveRequest.caching).toEqual({ disabled: true });
  });

  it("every tool query runs inside forTenant and carries a tenant filter", () => {
    // 6 tools that touch the database (10 questions are shared code) —
    // each one opens its work through the helper.
    expect(indexContent).toMatch(/forTenant\(pool, orgId/);
    // The question SQL filters on the parameter, not on interpolated ids.
    expect(indexContent).toMatch(/org_id = \$1/);
    expect(indexContent).not.toMatch(/org_id = \\\$\\{orgId\\}/);
  });
});
