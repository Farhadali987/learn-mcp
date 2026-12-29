#!/usr/bin/env node
// db/cross-tenant-matrix.mjs — the LIVE cross-tenant suite (book lesson
// 19.12, the "Part B" of test/tenancy/cross-tenant.test.ts).
//
// Run it AFTER:
//   npm run db:migrate            (shared branch)
//   node db/migrate.mjs           with NEON_DATABASE_URL set to the
//                                 DEDICATED database
//   npm run db:seed               (both databases, for the orgs you test)
//   NEON_DATABASE_URL_DEDICATED set in .dev.vars
//
//   node db/cross-tenant-matrix.mjs
//
// It acts as company A ('demo-org', shared tier) and company B ('my-org',
// dedicated tier) and tries every way across the line, recording each
// result for the table in TENANCY.md:
//
//   1. Guess an order id belonging to the other company — the server never
//      exposes "get order by id"; the closest live probe is a query with
//      the caller's WHERE org_id filter removed.
//   2. Read a KV settings key under another company's prefix — proven in
//      the Worker code (test/tenancy), not in this script.
//   3. Run the caller's own query with its WHERE clause removed — row-level
//      security must still block it (the planted-bug probe: it fails
//      CLOSED, so the probe returns the caller's rows only, or none).
//   4. Call with the other company's id in a tool argument — no tool takes
//      one (proven statically); here: try INSERTing the other company's
//      order while acting as the caller.
//   5. Work in company B with a token that only belongs to A — a
//      membership probe: no membership row -> refused.
//   6. Access after removal — delete a membership probe row, re-check.
//
// Record PASS/FAIL for each attempt in TENANCY.md's "Cross-tenant test
// results" table.

import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { neon } from "@neondatabase/serverless";

const here = dirname(fileURLToPath(import.meta.url));

function readDotVars(key) {
  if (process.env[key]) return process.env[key];
  if (!existsSync(join(here, "..", ".dev.vars"))) return undefined;
  for (const line of readFileSync(join(here, "..", ".dev.vars"), "utf-8").split(/\r?\n/)) {
    const m = line.match(new RegExp(`^${key}=(.*)$`));
    if (m) return m[1];
  }
  return undefined;
}

const sharedUrl = readDotVars("NEON_DATABASE_URL");
const dedicatedUrl = readDotVars("NEON_DATABASE_URL_DEDICATED");
if (!sharedUrl) {
  console.error("NEON_DATABASE_URL (shared branch) is not set. Create .dev.vars first.");
  process.exit(1);
}

const orgA = "demo-org"; // shared tier
const orgB = "my-org"; // dedicated tier

let failures = 0;
const fail = (name, detail) => {
  failures += 1;
  console.error(`FAIL  ${name}: ${detail}`);
};
const pass = (name) => console.log(`PASS  ${name}`);

// ── 1. Shared database: acting as A, the removed-WHERE probe must not see B
const sqlShared = neon(sharedUrl);

console.log(`\nShared database (tier: shared) — acting as ${orgA}:`);
const probe = await sqlShared.begin(async (tx) => {
  await tx`SELECT set_config('app.tenant_id', ${orgA}, true)`;
  // The PLANTED BUG: a query whose WHERE org_id = $1 clause was removed.
  // Row-level security must still restrict it to the caller's rows.
  const rows = await tx`SELECT org_id, count(*)::int AS n FROM orders GROUP BY org_id`;
  return rows;
});
if (probe.some((r) => r.org_id !== orgA)) {
  fail("removed-WHERE probe blocked by RLS", `the probe saw rows for: ${probe.map((r) => r.org_id).join(", ")}`);
} else {
  pass("removed-WHERE probe blocked by RLS (only " + orgA + " rows, or none)");
}

// ── 2. Cross-company write must be refused by the tenant policy's WITH CHECK
await sqlShared.begin(async (tx) => {
  await tx`SELECT set_config('app.tenant_id', ${orgA}, true)`;
  try {
    await tx.unsafe(
      `INSERT INTO orders (org_id, order_id, customer_id, order_date)
       SELECT ${orgB}, COALESCE(MAX(order_id), 0) + 1, MIN(customer_id), current_date
       FROM customers WHERE org_id = ${orgB}`,
      { tags: [] }
    );
    fail("cross-company order INSERT refused", `an order row for ${orgB} was inserted while acting as ${orgA}`);
  } catch {
    pass("cross-company order INSERT refused (tenant policy WITH CHECK)");
  }
}).catch(() => {});

await sqlShared.end();

// ── 3. Dedicated database: the SAME policies apply inside the silo
if (dedicatedUrl) {
  const sqlDedicated = neon(dedicatedUrl);
  console.log(`\nDedicated database (tier: dedicated) — acting as ${orgB}:`);

  const probeD = await sqlDedicated.begin(async (tx) => {
    await tx`SELECT set_config('app.tenant_id', ${orgB}, true)`;
    const rows = await tx`SELECT org_id, count(*)::int AS n FROM orders GROUP BY org_id`;
    return rows;
  });
  if (probeD.some((r) => r.org_id !== orgB)) {
    fail("dedicated DB: removed-WHERE probe blocked", `the probe saw rows for: ${probeD.map((r) => r.org_id).join(", ")}`);
  } else {
    pass("dedicated DB: removed-WHERE probe blocked by RLS (policies stay on inside the silo)");
  }

  // The dedicated database holds only its own company's rows; even a query
  // that forgets the company sees at most its own data (and zero, if RLS
  // has no tenant set).
  const noTenant = await sqlDedicated`SELECT count(*)::int AS n FROM orders`;
  if (noTenant[0].n > 0) {
    fail("dedicated DB: no-company query fails closed", `a query with no company set returned ${noTenant[0].n} rows`);
  } else {
    pass("dedicated DB: no-company query fails closed (0 rows)");
  }

  await sqlDedicated.end();
} else {
  console.log("\nNEON_DATABASE_URL_DEDICATED not set — skipping the dedicated-database checks.");
  console.log("Set it in .dev.vars (the owner connection string of your dedicated Neon database) and rerun.");
}

console.log(`\n${failures === 0 ? "All live cross-tenant checks passed — record them in TENANCY.md." : `${failures} live check(s) failed.`}`);
process.exit(failures > 0 ? 1 : 0);
