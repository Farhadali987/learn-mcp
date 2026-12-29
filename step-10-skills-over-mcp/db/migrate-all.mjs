#!/usr/bin/env node
// db/migrate-all.mjs — apply the SAME numbered migrations to EVERY tenant
// database (book lesson 19.6 / TENANCY.md, "Migrations" row).
//
// One deployment serves two kinds of company:
//   * shared tier   — the shared Neon branch (NEON_DATABASE_URL below)
//   * enterprise    — its own dedicated Neon database
//                     (NEON_DATABASE_URL_DEDICATED, or any number of
//                     NEON_DATABASE_URL_DEDICATED_<NAME> variables).
// If one database is left behind a migration, a later tool call on that
// company fails with a missing-column error. This script runs the pending
// migrations on each database in one run, and reports which database got
// which files, so a two-migrations-behind enterprise database shows up.
//
// Usage:
//   node db/migrate-all.mjs
//
// It reuses db/migrate.mjs's runner (one file, no framework), pointed at
// each database in turn.
import { migrate } from "./migrate.mjs";

const shared = process.env.NEON_DATABASE_URL;
if (!shared) {
  console.error(
    "NEON_DATABASE_URL is not set. Put it in .dev.vars (the owner/pooled " +
      "connection string of the SHARED branch)."
  );
  process.exit(1);
}

// Every dedicated tenant database: NEON_DATABASE_URL_DEDICATED plus any
// NEON_DATABASE_URL_DEDICATED_<NAME> the learner adds per enterprise company.
const dedicatedNames = Object.keys(process.env)
  .filter((k) => k === "NEON_DATABASE_URL_DEDICATED" || k.startsWith("NEON_DATABASE_URL_DEDICATED_"))
  .sort();

const targets = [
  { label: "shared (HYPERDRIVE)", url: shared },
  ...dedicatedNames.map((k) => ({ label: k.toLowerCase(), url: process.env[k] })),
];

let failed = 0;
for (const t of targets) {
  console.log(`\n=== ${t.label} ===`);
  try {
    await migrate(t.url);
  } catch (err) {
    failed += 1;
    console.error(`migration on ${t.label} FAILED: ${(err as Error).message}`);
  }
}

if (failed > 0) {
  console.error(`\n${failed} database(s) failed — a tenant database is out of step; rerun after fixing.`);
  process.exit(1);
}
console.log("\nAll tenant databases are up to date.");
