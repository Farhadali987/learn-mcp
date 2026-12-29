#!/usr/bin/env node
// evals/run-retrieval.mjs — `npm run eval:retrieval` (real) /
// `npm run eval:retrieval:test` (offline, the CI gate).
//
// Measures retrieval on the FIXED question set in evals/retrieval.json, the
// way lesson 19.16 wants: two numbers — found-in-the-top-three (did the
// expected document+line come back in the top three?) and correct abstention
// (did the off-topic question get abstained, not a closest-wrong rule?).
//
// Two backends:
//
//   test  (`npm run eval:retrieval:test`) — offline. It embeds each company's
//     passages with the deterministic test embedder from db/embed-lib.mjs and
//     ranks them in-process with searchByMeaning, so it needs NO database,
//     no network and no login. This is the CI gate: any drop below 100% on
//     either metric exits non-zero, so a change that makes retrieval worse
//     fails the build before a user sees a wrong citation.
//
//   real  (`npm run eval:retrieval`) — measured. It embeds the QUESTIONS with
//     bge-m3 on Workers AI (REST, via WORKERS_AI_API_TOKEN in .dev.vars) and
//     runs the SAME pgvector SQL the search tool runs, per company, under
//     forced RLS. It reports the two metrics AND scans a few thresholds so
//     you can tune ABSTAIN_THRESHOLD in src/embed.ts; it exits 0 (informational
//     — the hard gate is the offline run).
//
// Run it after `npm run embed` (real) has loaded the passages, or run the
// offline mode any time to check the question set and the test embedder.

import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { deterministicEmbed, searchByMeaning, ABSTAIN_THRESHOLD } from "../db/embed-lib.mjs";

// NOTE: `@neondatabase/serverless` is imported LAZILY, only in real mode, so
// the offline gate (`--mode=test`) runs on a bare clone with no node_modules
// and no network: it embeds the question set's passages in-memory instead.

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");

function readDotVars() {
  if (!existsSync(join(root, ".dev.vars"))) return {};
  const out = {};
  for (const line of readFileSync(join(root, ".dev.vars"), "utf-8").split(/\r?\n/)) {
    const m = line.match(/^([A-Z_]+)=(.*)$/);
    if (m) out[m[1]] = m[2];
  }
  return out;
}
const vars = readDotVars();

const mode = process.argv.includes("--mode=test") || process.env.EVAL_MODE === "test" ? "test" : "real";
const questionSet = JSON.parse(readFileSync(join(here, "retrieval.json"), "utf-8"));
const k = questionSet.k ?? 3;
const vectorLiteral = (vec) => "[" + vec.join(",") + "]";

// ── test backend: passages embedded in-memory, no database ──────────────────
function buildTestPassages() {
  const policies = JSON.parse(readFileSync(join(root, "db", "policies.json"), "utf-8"));
  const byOrg = {};
  for (const company of policies.companies) {
    const list = [];
    for (const doc of company.documents) {
      doc.rules.forEach((content, i) => {
        list.push({ document: doc.documentId, line: i + 1, content, embedding: deterministicEmbed(content) });
      });
    }
    byOrg[company.orgId] = list;
  }
  return byOrg;
}

async function testSearch(org, question, threshold) {
  const passages = buildTestPassages()[org];
  const qVec = deterministicEmbed(question);
  return searchByMeaning(passages, qVec, threshold, k).hits;
}

// ── real backend: bge-m3 for the question, pgvector SQL under RLS ──────────
const WORKERS_AI_MODEL = "@cf/baai/bge-m3";
const WORKERS_AI_ACCOUNT = process.env.WORKERS_AI_ACCOUNT_ID ?? vars.WORKERS_AI_ACCOUNT_ID;
const WORKERS_AI_TOKEN = process.env.WORKERS_AI_API_TOKEN ?? vars.WORKERS_AI_API_TOKEN;

async function embedAi(text) {
  const url =
    `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(WORKERS_AI_ACCOUNT)}/ai/` +
    `${encodeURIComponent(WORKERS_AI_MODEL)}/run`;
  const res = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${WORKERS_AI_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ text, task_type: "retrieval" }),
  });
  if (!res.ok) throw new Error(`Workers AI embed failed (HTTP ${res.status}).`);
  const body = await res.json();
  const vector = body?.result?.data ?? body?.data ?? (Array.isArray(body?.result) ? body.result : null);
  if (!Array.isArray(vector)) throw new Error("Could not read the bge-m3 vector from the response.");
  if (vector.length !== 1024) throw new Error(`bge-m3 returned ${vector.length} numbers, expected 1024.`);
  return vector;
}

async function realSearch(databaseUrl, org, question, threshold) {
  // Lazy import: real mode only, so the offline gate needs no node_modules.
  const { neon } = await import("@neondatabase/serverless");
  const sql = neon(databaseUrl);
  const qVec = await embedAi(question);
  // The EXACT query shape the search_sales_policy tool runs, under forced RLS:
  // set the tenant per transaction, ORDER BY cosine distance, top-k, and a
  // WHERE distance < threshold so off-topic questions return zero rows.
  const rows = await sql.begin(async (tx) => {
    await tx`SELECT set_config('app.tenant_id', ${org}, true)`;
    const r = await tx`
      SELECT document, line, (embedding <=> ${vectorLiteral(qVec)}::vector) AS distance
       FROM policy_passages
      WHERE embedding <=> ${vectorLiteral(qVec)}::vector < ${threshold}
      ORDER BY embedding <=> ${vectorLiteral(qVec)}::vector ASC
      LIMIT ${k}`;
    await tx`SELECT set_config('app.tenant_id', '', true)`;
    return r;
  });
  await sql.end();
  return rows.map((row) => ({
    document: row.document,
    line: row.line,
    similarity: Math.round((1 - Number(row.distance)) * 100) / 100,
  }));
}

// ── scoring ─────────────────────────────────────────────────────────────────
function grade(hits, question) {
  if (question.expected === "abstain") {
    return { metric: "abstain", ok: hits.length === 0, detail: hits.length === 0 ? "abstained" : `returned ${hits.length} hit(s), expected abstain` };
  }
  const want = question.expected;
  const inTopK = hits.slice(0, k).some((h) => h.document === want.document && h.line === want.line);
  return { metric: "found", ok: inTopK, detail: inTopK ? `expected ${want.document}:${want.line} in top ${k}` : `expected ${want.document}:${want.line}, got [${hits.map((h) => h.document + ":" + h.line).join(", ") || "none"}]` };
}

function report(org, results) {
  const found = results.filter((r) => r.metric === "found");
  const abstained = results.filter((r) => r.metric === "abstain");
  const foundOk = found.filter((r) => r.ok).length;
  const abstOk = abstained.filter((r) => r.ok).length;
  console.log(
    `  ${org}: found ${foundOk}/${found.length} in top-${k} · ` +
      `correctly abstained ${abstOk}/${abstained.length}`
  );
  for (const r of results) if (!r.ok) console.log(`    ✗ [${r.metric}] ${r.detail}`);
  return { foundOk, foundTotal: found.length, abstOk, abstTotal: abstained.length };
}

// ── main ────────────────────────────────────────────────────────────────────
if (mode === "test") {
  console.log(`Offline retrieval eval (test embedder, threshold ${ABSTAIN_THRESHOLD}) — no database needed.`);
  let allOk = true;
  const orgs = [...new Set(questionSet.questions.map((q) => q.org))];
  for (const org of orgs) {
    const results = await Promise.all(questionSet.questions
      .filter((q) => q.org === org)
      .map(async (q) => ({ ...grade(await testSearch(org, q.question, ABSTAIN_THRESHOLD), q), question: q })));
    const s = report(org, results);
    allOk = allOk && s.foundOk === s.foundTotal && s.abstOk === s.abstTotal;
  }
  console.log(allOk ? "\nPASS: offline retrieval is 100% on both metrics — CI gate green." : "\nFAIL: a metric dropped. Fix the question set / test embedder / threshold before the build is green.");
  process.exit(allOk ? 0 : 1);
}

// real mode
if (!WORKERS_AI_ACCOUNT || !WORKERS_AI_TOKEN) {
  console.error("Real mode needs WORKERS_AI_ACCOUNT_ID and WORKERS_AI_API_TOKEN in .dev.vars. Run `npm run eval:retrieval:test` for the offline gate instead.");
  process.exit(1);
}
const databaseUrl = process.env.NEON_DATABASE_URL ?? vars.NEON_DATABASE_URL;
if (!databaseUrl) {
  console.error("Real mode needs NEON_DATABASE_URL in .dev.vars (your step-09 branch).");
  process.exit(1);
}

console.log(`Measured retrieval eval (bge-m3, threshold ${ABSTAIN_THRESHOLD}) — run after npm run embed.\n`);
const orgs = [...new Set(questionSet.questions.map((q) => q.org))];
for (const org of orgs) {
  const results = questionSet.questions
    .filter((q) => q.org === org)
    .map(async (q) => grade(await realSearch(databaseUrl, q.question, ABSTAIN_THRESHOLD), q));
  const settled = await Promise.all(results);
  report(org, settled);
}

// Threshold scan: find a threshold that keeps found=100% while abstaining on
// every off-topic question. This is where ABSTAIN_THRESHOLD gets tuned.
console.log(`\nThreshold scan (found vs. abstain, ${orgs.length} company/cies):`);
for (const t of [0.15, 0.3, 0.45, 0.6, 0.62, 0.7, 0.8]) {
  let foundOk = 0, foundTotal = 0, abstOk = 0, abstTotal = 0;
  for (const org of orgs) {
    for (const q of questionSet.questions.filter((x) => x.org === org)) {
      const hits = await realSearch(databaseUrl, q.question, t);
      const r = grade(hits, q);
      if (r.metric === "found") { foundTotal++; if (r.ok) foundOk++; }
      else { abstTotal++; if (r.ok) abstOk++; }
    }
  }
  const best = foundOk === foundTotal && abstOk === abstTotal ? "  ← clean" : "";
  console.log(`  ${t.toFixed(2)}: found ${foundOk}/${foundTotal} · abstain ${abstOk}/${abstTotal}${best}`);
}
console.log(`\nPick the threshold that keeps found at 100% and abstains cleanly, then set it in src/embed.ts (ABSTAIN_THRESHOLD).`);
