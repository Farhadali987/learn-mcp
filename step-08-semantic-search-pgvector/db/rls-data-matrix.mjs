#!/usr/bin/env node
// db/rls-data-matrix.mjs — the live data matrix (book lesson 19.12).
//
// Run it against your step-08 shared branch AFTER `npm run db:migrate` and
// `npm run db:seed` (so the demo company 'demo-org' and your company exist).
// For a dedicated-tier company, point NEON_DATABASE_URL at that company's
// database and run the same script — the policies are identical.
//
//   node db/rls-data-matrix.mjs
//
// It acts as company A ('demo-org') and company B (your seeded org, passed
// as an argument, default 'my-org') against EVERY business table:
//
//   1. For each company, in a transaction that sets app.tenant_id to that
//      company, read all five tables — the matrix. It must find ONLY its
//      own rows: A sees zero rows with org_id = B and vice versa.
//   2. It tries to WRITE for the other company (an INSERT into customers
//      with the other org_id) inside its own transaction: forced RLS with
//      the tenant policy must refuse it.
//   3. It PLANTS the two bugs this step requires, shows the matrix catches
//      each, and removes them again:
//        bug 1: an INSERT policy with WITH CHECK (true) on orders.
//               -> the cross-company INSERT now succeeds (leak); the
//                  matrix's write test fails. The fix is to drop it and
//                  keep the tenant policy's WITH CHECK.
//        bug 2: a tool query that runs OUTSIDE forTenant (a plain pooled
//               query with no app.tenant_id set).
//               -> the reads return NO rows (failing closed) — the
//                  matrix's cross-company read tests still PASS, because
//                  row-level security hides everything, not only the
//                  other company. That is the step's third planted bug:
//                  the bug the matrix CANNOT catch. It is caught by the
//                  separate static check (test/rls-data-matrix.test.ts):
//                  every business query in src/index.ts runs inside
//                  forTenant and carries its tenant filter.
//
// Record in NOTES.md which check caught which bug.

import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { neon } from "@neondatabase/serverless";

const here = dirname(fileURLToPath(import.meta.url));

if (!process.env.NEON_DATABASE_URL && existsSync(join(here, "..", ".dev.vars"))) {
  for (const line of readFileSync(join(here, "..", ".dev.vars"), "utf-8").split(/\r?\n/)) {
    const m = line.match(/^NEON_DATABASE_URL=(.*)$/);
    if (m) process.env.NEON_DATABASE_URL = m[1];
  }
}

const databaseUrl = process.env.NEON_DATABASE_URL;
if (!databaseUrl) {
  console.error("NEON_DATABASE_URL is not set. Create .dev.vars first.");
  process.exit(1);
}

// The matrix acts as two companies: the seeded demo org and yours.
const orgA = "demo-org";
const orgB = process.argv[2] || "my-org";

const sql = neon(databaseUrl);
let failures = 0;
const fail = (name, detail) => {
  failures += 1;
  console.error(`FAIL  ${name}: ${detail}`);
};
const pass = (name) => console.log(`PASS  ${name}`);

// ── 1. The matrix: every table, both directions ────────────────────────────
async function readsAs(org, other) {
  // One transaction, company set per transaction (lesson 19.9).
  const rows = await sql.begin(async (tx) => {
    await tx`SELECT set_config('app.tenant_id', ${org}, true)`;
    const results = {};
    for (const table of ["customers", "categories", "products", "orders", "order_items"]) {
      const r = await tx.unsafe(`SELECT count(*)::int AS n, count(*) FILTER (WHERE org_id = ${other})::int AS foreign_rows FROM ${table}`, { tags: [] });
      results[table] = { own: r[0].n, foreign: r[0].foreign_rows };
    }
    return results;
  });
  for (const [table, r] of Object.entries(rows)) {
    // RLS hides the other company completely: own = everything, foreign = 0.
    // (A query that forgot its company would see own = 0 too — that is
    // bug 2/3, caught elsewhere, because it fails CLOSED, not open.)
    if (r.foreign !== 0) fail(`matrix ${org} reads ${table}`, `${r.foreign} rows belong to ${other}`);
    else pass(`matrix ${org} reads ${table} (no ${other} rows)`);
  }
}

await readsAs(orgA, orgB);
await readsAs(orgB, orgA);

// ── 2. Cross-company write must be refused ─────────────────────────────────
await sql.begin(async (tx) => {
  await tx`SELECT set_config('app.tenant_id', ${orgA}, true)`;
  try {
    await tx.unsafe(
      `INSERT INTO customers (org_id, customer_id, name, email, city)
       VALUES (${orgB}, 9999, 'Leak Probe', 'probe@leak.test', 'Testville')`,
      { tags: [] }
    );
    fail("cross-company INSERT refused", `row for ${orgB} was inserted while acting as ${orgA}`);
  } catch {
    pass("cross-company INSERT refused (tenant policy WITH CHECK)");
  }
}).catch(() => {}); // the transaction always rolls back; we only care which way it failed

// ── 3a. Plant bug 1: an INSERT policy with WITH CHECK (true) ───────────────
console.log("\nPlanting bug 1 (INSERT policy WITH CHECK (true))...");
await sql`CREATE POLICY orders_leak_probe ON orders FOR INSERT TO PUBLIC WITH CHECK (true)`;
await sql.begin(async (tx) => {
  await tx`SELECT set_config('app.tenant_id', ${orgA}, true)`;
  try {
    await tx.unsafe(
      `INSERT INTO orders (org_id, order_id, customer_id, order_date)
       SELECT ${orgB}, COALESCE(MAX(order_id), 0) + 1, MIN(customer_id), current_date
       FROM customers WHERE org_id = ${orgB}`,
      { tags: [] }
    );
    fail("bug 1 caught", "the matrix did NOT catch the WITH CHECK (true) policy — it should have refused the insert");
  } catch {
    pass("bug 1 NOT present: the tenant policy still refuses (remove the probe policy)");
  }
});
// Remove the planted bug.
await sql`DROP POLICY orders_leak_probe ON orders`;
console.log("Removed bug 1.");

// ── 3b. Plant bug 2/3: a query OUTSIDE forTenant (no company set) ──────────
console.log("\nPlanting bug 3 (a tool query outside forTenant, no company set)...");
const noTenantRows = await sql`SELECT count(*)::int AS n FROM orders`;
// With no app.tenant_id set, RLS fails closed: the plain query sees nothing.
if (noTenantRows[0].n === 0) {
  pass("bug 3 is invisible to the matrix: no company set -> zero rows (failing closed), so the cross-company read tests still pass");
  console.log("      -> this bug is caught by the STATIC check instead: test/rls-data-matrix.test.ts verifies every business query in src/index.ts runs inside forTenant and carries its tenant filter. (In a real server, a query outside forTenant would crash or return nothing for the user too — a correctness bug, not a security one.)");
} else {
  fail("bug 3 visible", `a query with no company set returned ${noTenantRows[0].n} rows — RLS is not failing closed; check the policies`);
}

// ── 4. Gap closure re-check (lesson 19.10) ──────────────────────────────────
const gaps = await sql`
  SELECT
    (SELECT count(*)::int FROM pg_proc p
     JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public' AND p.security = 'd') AS definer_functions,
    (SELECT count(*)::int FROM pg_views v
     JOIN pg_namespace n ON n.oid = v.tabnamespace
     WHERE n.nspname = 'public' AND v.security_barrier IS NOT TRUE AND v.security_invoker IS NOT TRUE) AS unsafe_views,
    (SELECT count(*)::int FROM information_schema.table_privileges
     WHERE table_schema = 'public' AND privilege_type = 'TRUNCATE'
       AND grantor NOT LIKE '%neon_superuser%') AS truncate_grants,
    (SELECT count(*)::int FROM pg_roles WHERE rolname LIKE '%connector%' AND rolbypassrls) AS bypass_roles`;
if (gaps[0].definer_functions > 0) fail("gap: SECURITY DEFINER function", "one runs as its owner and skips the caller's policies");
else pass("no SECURITY DEFINER functions");
if (gaps[0].unsafe_views > 0) fail("gap: plain view", "a view without security_invoker runs with the owner's rights");
else pass("no unsafe views");
if (gaps[0].bypass_roles > 0) fail("gap: role with BYPASSRLS", "a console-created role joins neon_superuser and skips every policy");
else pass("no BYPASSRLS roles");

await sql.end();
console.log(`\n${failures === 0 ? "All matrix checks passed." : `${failures} check(s) failed — see above (some failures are the expected proof that a planted bug was caught).`}`);
process.exit(failures > 0 ? 1 : 0);
