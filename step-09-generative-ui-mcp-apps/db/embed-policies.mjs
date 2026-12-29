#!/usr/bin/env node
// db/embed-policies.mjs — `npm run embed` (or `npm run embed:test`).
//
// Splits each company's sales policies into ONE PASSAGE PER RULE, embeds each
// rule, and loads the passages (and the products' description embeddings) into
// Neon under forced row-level security. The SAME model must embed the passages
// and the questions: a cosine distance is only meaningful when both vectors
// live in the same space (field guide F4, practice question 1). So this script
// and the `embed()` helper in src/embed.ts use one model end to end.
//
// Two modes:
//
//   * test  (`npm run embed:test`, or EMBEDDER=test) — the deterministic
//     test embedder from db/embed-lib.mjs. No network, no login, no token:
//     it is what `npm test` and the CI retrieval eval run, so they need
//     nothing beyond a local database. The fixed question set
//     (evals/retrieval.json) is tuned to it, so it finds the right line
//     and abstains where it should.
//
//   * real  (`npm run embed`, default) — bge-m3 on Workers AI, called from
//     this script through the REST API with YOUR account's API token. The
//     token and account id live in .dev.vars (never committed) under
//     WORKERS_AI_API_TOKEN and WORKERS_AI_ACCOUNT_ID — NOT under the names
//     cf reads (CLOUDFLARE_API_TOKEN), so the deploy can't pick them up.
//     This is the MEASURED run: it writes real 1,024-dim vectors, and
//     `npm run eval:retrieval` (real mode) is where you tune the threshold.
//
// Run it AFTER `npm run db:migrate` and `npm run db:seed` (the companies'
// products must exist for the product-description embeddings). It is
// idempotent: each document's passages are replaced, not appended.
//
// It writes for TWO companies, one transaction each (lesson 19.9):
//   demo-org — the more generous limits
//   my-org   — the stricter, lower ones
// so the SAME question returns each company's OWN rule.

import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { neon } from "@neondatabase/serverless";
import { deterministicEmbed } from "./embed-lib.mjs";

const here = dirname(fileURLToPath(import.meta.url));

// ── .dev.vars reader (same pattern as db/seed-demo.mjs) ─────────────────────
function readDotVars() {
  if (!existsSync(join(here, "..", ".dev.vars"))) return {};
  const out = {};
  for (const line of readFileSync(join(here, "..", ".dev.vars"), "utf-8").split(/\r?\n/)) {
    const m = line.match(/^([A-Z_]+)=(.*)$/);
    if (m) out[m[1]] = m[2];
  }
  return out;
}
const vars = readDotVars();
const databaseUrl = process.env.NEON_DATABASE_URL ?? vars.NEON_DATABASE_URL;
if (!databaseUrl) {
  console.error("NEON_DATABASE_URL is not set. Create .dev.vars first (your step-09 Neon branch, -pooled).");
  process.exit(1);
}

// ── mode: test embedder or the real bge-m3 via the Workers AI REST API ──────
const mode = process.argv.includes("--mode=test") || process.env.EMBEDDER === "test" ? "test" : "ai";

const WORKERS_AI_MODEL = "@cf/baai/bge-m3";
const WORKERS_AI_ACCOUNT = process.env.WORKERS_AI_ACCOUNT_ID ?? vars.WORKERS_AI_ACCOUNT_ID;
const WORKERS_AI_TOKEN = process.env.WORKERS_AI_API_TOKEN ?? vars.WORKERS_AI_API_TOKEN;

async function embedAi(text) {
  // REST endpoint: POST .../ai/@cf%2Fbaai%2Fbge-m3/run, Bearer auth.
  const url =
    `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(WORKERS_AI_ACCOUNT)}/ai/` +
    `${encodeURIComponent(WORKERS_AI_MODEL)}/run`;
  const res = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${WORKERS_AI_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ text, task_type: "retrieval" }),
  });
  if (!res.ok) {
    throw new Error(`Workers AI embed failed (HTTP ${res.status}): ${(await res.text()).slice(0, 300)}`);
  }
  const body = await res.json();
  // The response shape has moved between API generations; accept `result.data`,
  // `data`, or a bare array — and fail loudly on a wrong width (practice q.8).
  const vector = body?.result?.data ?? body?.data ?? (Array.isArray(body?.result) ? body.result : null);
  if (!Array.isArray(vector)) {
    throw new Error(`Unexpected Workers AI response shape; could not read the vector.`);
  }
  if (vector.length !== 1024) {
    throw new Error(`Embedding model returned ${vector.length} numbers, expected 1024 (vector(1024) column).`);
  }
  return vector;
}

// The one embedder for both sides of every distance.
const embedText = async (text) => (mode === "test" ? deterministicEmbed(text) : await embedAi(text));

if (mode === "ai" && (!WORKERS_AI_ACCOUNT || !WORKERS_AI_TOKEN)) {
  console.error(
    "Real mode needs WORKERS_AI_ACCOUNT_ID and WORKERS_AI_API_TOKEN in .dev.vars. " +
      "Run `npm run embed:test` for the offline (test-embedder) load instead — CI uses that."
  );
  process.exit(1);
}

const policies = JSON.parse(readFileSync(join(here, "policies.json"), "utf-8"));
const sql = neon(databaseUrl);

// vector -> the pgvector literal text form, e.g. "[0.1,0.2,...]".
const vectorLiteral = (vec) => "[" + vec.join(",") + "]";

console.log(`Mode: ${mode === "test" ? "test embedder (offline, deterministic)" : "real bge-m3 via Workers AI"}`);
console.log(`Target: two companies under forced RLS, one transaction each.\n`);

for (const company of policies.companies) {
  const { orgId, label, documents } = company;

  await sql.begin(async (tx) => {
    // One company per transaction (lesson 19.9): set the tenant, do every
    // write for this company, then the transaction ends and clears it.
    await tx`SELECT set_config('app.tenant_id', ${orgId}, true)`;

    let passageCount = 0;
    for (const doc of documents) {
      // Replace the previous version of this document: drop its passages,
      // upsert the document row (bumping the version), then one passage per rule.
      await tx`DELETE FROM policy_passages WHERE document = ${doc.documentId}`;
      await tx`
        INSERT INTO policy_documents (org_id, document_id, title, version)
        VALUES (${orgId}, ${doc.documentId}, ${doc.title}, 1)
        ON CONFLICT (org_id, document_id) DO UPDATE SET
          title = EXCLUDED.title, version = policy_documents.version + 1, updated_at = now()`;

      for (let line = 1; line <= doc.rules.length; line++) {
        const rule = doc.rules[line - 1];
        const embedding = await embedText(rule);
        await tx`
          INSERT INTO policy_passages (org_id, document, line, content, embedding)
          VALUES (${orgId}, ${doc.documentId}, ${line}, ${rule}, ${vectorLiteral(embedding)}::vector)`;
        passageCount += 1;
      }
    }

    // Fill the products' description embeddings (the text itself came from
    // migration 005 for demo-org; my-org's products, if seeded, pick up
    // theirs the same way). Only products with a description and no vector yet.
    const prods = await tx.unsafe(
      `SELECT product_id, name, description FROM products
       WHERE description IS NOT NULL AND description_embedding IS NULL`,
      { tags: [] }
    );
    for (const p of prods) {
      const embedding = await embedText(p.description);
      await tx`
        UPDATE products SET description_embedding = ${vectorLiteral(embedding)}::vector
        WHERE product_id = ${p.product_id}`;
    }

    // Clear the tenant for the rest of this transaction (harmless, it commits
    // next; kept for the lesson 19.9 "never let it ride on the pool" rule).
    await tx`SELECT set_config('app.tenant_id', '', true)`;

    console.log(`${orgId} (${label}): ${documents.length} documents, ${passageCount} passages, ${prods.length} product description(s) embedded.`);
  });
}

console.log(`\nDone. Load complete for ${policies.companies.length} companies (${mode} mode).`);
console.log(`Now run the retrieval eval: npm run ${mode === "test" ? "eval:retrieval:test" : "eval:retrieval"}`);
await sql.end();
