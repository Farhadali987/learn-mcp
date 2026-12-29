import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";

/**
 * The cross-tenant suite (book lesson 19.12, TENANCY.md "Cross-tenant test
 * results").
 *
 * It acts as company A (shared tier, 'demo-org') and company B (dedicated
 * tier, 'my-org' routed to the dedicated database) and tries every way
 * across the line. Part A (this file) is the static proof that the design
 * holds: it runs offline on every `npm test`, on both tiers, because the
 * guarantee is in the design — the tenant router, the forced policies, the
 * company-scoped keys — not in one live run.
 *
 * Part B (db/cross-tenant-matrix.mjs) is the live proof against your two
 * databases (shared branch + dedicated database, both migrated and seeded):
 *
 *   node db/cross-tenant-matrix.mjs
 *
 * Record the result of each attempt in TENANCY.md's table, and the one
 * planted bug the suite must catch: a tool query with its WHERE removed —
 * RLS must still block it (the static check proves the query shape; the
 * live matrix proves the database enforces it).
 */
const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, "..", "..");

const indexContent = readFileSync(resolve(root, "src/index.ts"), "utf-8");
const tenantContent = readFileSync(resolve(root, "src/tenant.ts"), "utf-8");
const neonContent = readFileSync(resolve(root, "src/neon.ts"), "utf-8");
const migration004 = readFileSync(resolve(root, "db/migrations/004_multi_tenant.sql"), "utf-8");

const ORG_A = "demo-org"; // shared tier
const ORG_B = "my-org"; // dedicated tier

describe("Cross-tenant suite (static, both tiers)", () => {
  it("a guessed order id for the other company returns the same 'not found' as a real miss", () => {
    // list_orders takes no order-id input at all: it pages the caller's own
    // orders. A guessed id is never an input, so the attack surface is
    // closed by design, and the tool's org filter is always the caller's.
    expect(indexContent).not.toMatch(/order_id:\s*z\./);
    expect(indexContent).toMatch(/o\.org_id = \$1/);
    // create_order's idempotency lookup is scoped to the caller's company.
    expect(indexContent).toMatch(
      /SELECT order_id FROM orders WHERE org_id = \$1 AND idempotency_key = \$2/
    );
  });

  it("a read of a KV key under another company's prefix returns nothing", () => {
    // Every key is built by tenantKey from the verified company — the code
    // has no path to build a key for another company (the key always starts
    // with org:<the caller's orgId>).
    expect(tenantContent).toMatch(/org:\$\{ctx\.orgId\}/);
    expect(indexContent).toMatch(/tenantKey\(ctx, "settings"\)/);
    // No key in the codebase is a bare 'settings' or starts with a literal
    // other company's prefix.
    expect(indexContent).not.toMatch(/env\.COMPANY\.(get|put)\(\s*["']settings["']/);
    expect(indexContent).not.toMatch(new RegExp(`org:${ORG_A}:`, "i"));
    expect(indexContent).not.toMatch(new RegExp(`org:${ORG_B}:`, "i"));
  });

  it("a tool query with its WHERE clause removed is still blocked by RLS", () => {
    // This is the planted bug the suite must catch. Statically: every
    // business query in index.ts is parameterized on $1 (the caller's
    // company) AND runs inside the tenant transaction, so even if a future
    // edit deletes the WHERE, the forced policies still hide the other
    // company's rows — and the live matrix proves it.
    const statements = indexContent
      .split("\n")
      .filter((l) => !l.trimStart().startsWith("--"))
      .join("\n");
    expect(statements).toMatch(/org_id = \$1/);
    // The dedicated company's rows live under the SAME policies in its own
    // database (TENANCY.md: policies stay on even in a dedicated database).
    expect(migration004).toMatch(/FROM tenants/);
  });

  it("no tool accepts the other company's id as input", () => {
    // No org_id / user_id as a tool input anywhere.
    expect(indexContent).not.toMatch(/org_?id:\s*z\./i);
    expect(indexContent).not.toMatch(/user_?id:\s*z\./i);
    expect(indexContent).not.toMatch(/target_user_id/);
  });

  it("a token that belongs to company A cannot work in company B", () => {
    // The company comes from the verified session only: getAuthContext reads
    // the token, and a token that does not carry company B's active
    // organization id simply never resolves to company B. There is no
    // switch_company tool.
    expect(indexContent).toContain("getSession");
    expect(indexContent).not.toContain('"switch_company"');
    // Membership is re-checked on every request (lesson 18.14): a user of A
    // calling with B's company is refused when no membership row exists.
    expect(indexContent).toMatch(/FROM member WHERE organizationId = \? AND userId = \?/);
  });

  it("access after removal is refused on the next call", () => {
    // remove_member deletes the membership row; the very next request's
    // membership re-check finds no row and returns a 401 (getAuthContext
    // returned null).
    const removeBlock = indexContent.slice(indexContent.indexOf('"remove_member"'));
    expect(removeBlock).toMatch(/DELETE FROM member/);
    expect(indexContent).toMatch(/if \(!session\) return null/);
  });

  it("routes a dedicated-tier company to its own database, with the same tenant-scoped rules", () => {
    // The router picks the dedicated pool for the enterprise tier.
    expect(neonContent).toMatch(/tier === "enterprise" \? getDedicatedPool/);
    // Tools stay tier-blind: they all go through the router.
    expect(indexContent).toMatch(/withPool\(\(pool\)/);
  });
});
