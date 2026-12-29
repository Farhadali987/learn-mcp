#!/usr/bin/env node
// db/migrate.mjs — the simple migration runner for this project.
//
// Reads db/migrations/*.sql in filename order, applies each file to the
// database named in NEON_DATABASE_URL (your step-10 shared branch), and records which
// files ran in a `migrations` table so re-running is a no-op. One file, no
// framework: the learner reads every line of it.
//
// Usage:
//   node db/migrate.mjs            # apply pending migrations
//   NEON_DATABASE_URL=... node db/migrate.mjs
//
// db/migrate-all.mjs imports migrate() below to apply the SAME files to every
// tenant database (the shared branch and each dedicated one).
//
// Never run this against a branch another step is graded on — each step has
// its own Neon branch (see AGENTS.md, "One Neon branch per step").

import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { neon } from "@neondatabase/serverless";

const here = dirname(fileURLToPath(import.meta.url));

/**
 * Apply every pending migration in db/migrations/ to `databaseUrl`.
 * Records applied files in the database's `migrations` table.
 */
export async function migrate(databaseUrl) {
  // neon() returns a promise-based, single-query function. We call it
  // sequentially; Neon is one connection per call, which is fine for migrations.
  const sql = neon(databaseUrl);

  async function ensureMigrationsTable() {
    await sql`
      CREATE TABLE IF NOT EXISTS migrations (
        filename TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`;
  }

  async function alreadyApplied() {
    const rows = await sql`SELECT filename FROM migrations ORDER BY filename`;
    return new Set(rows.map((r) => r.filename));
  }

  async function applyOne(file, body) {
    // Each migration file is a single transaction: either every statement in it
    // succeeds, or none of it is kept.
    await sql.begin(async (tx) => {
      await tx.unsafe(body, { tags: [] });
      await tx`INSERT INTO migrations (filename) VALUES (${file})`;
    });
    console.log(`applied ${file}`);
  }

  const dir = join(here, "migrations");
  const files = readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort(); // 001_... runs before 002_..., etc.

  if (files.length === 0) {
    console.log("No migration files found in db/migrations/ — nothing to do.");
    return;
  }

  await ensureMigrationsTable();
  const done = await alreadyApplied();

  let applied = 0;
  for (const file of files) {
    if (done.has(file)) {
      console.log(`skipped ${file} (already applied)`);
      continue;
    }
    const body = readFileSync(join(dir, file), "utf-8");
    await applyOne(file, body);
    applied += 1;
  }

  if (applied === 0) {
    console.log("Database is up to date — all migrations already applied.");
  }
  await sql.end();
}

// Run directly: `node db/migrate.mjs` migrates NEON_DATABASE_URL.
const isMain = process.argv[1] && join(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const databaseUrl = process.env.NEON_DATABASE_URL;
  if (!databaseUrl) {
    console.error(
      "NEON_DATABASE_URL is not set. Put it in .dev.vars (local) or set it as a " +
        "Wrangler secret (deployed). It is the connection string of your step-10 " +
        "Neon branch, ideally the -pooled endpoint."
    );
    process.exit(1);
  }
  await migrate(databaseUrl);
}
