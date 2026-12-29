// db/embed-lib.mjs — the deterministic test embedder, shared by the standalone
// Node scripts (db/embed-policies.mjs, evals/run-retrieval.mjs) and the unit
// tests.
//
// src/embed.ts holds the SAME embedder for the Worker (TypeScript). This file
// re-implements it in plain JavaScript because Node's scripts here can't
// import a .ts file, and the tests run offline with it too. KEEP THE TWO IN
// LOCKSTEP: the weights, the topic list, the word fingerprint and the
// threshold must match, or a question set that passes offline would disagree
// with the passages the learner actually loaded into Neon.
//
// It is a FIXED-BASIS embedder, not the real model: it gives shared topic
// words a strong shared direction and each distinct word a small individual
// one, so (a) a "discount" question really does rank the discount passage
// first, (b) an off-topic question points nowhere near the policy's
// direction, and (c) it is fully reproducible with no network. It returns
// exactly EMBEDDING_DIM numbers — the same width the real model (bge-m3,
// 1,024) does — so the SQL is identical either way.
//
// Tuned on the fixed question set (evals/retrieval.json) so that, under
// cosine distance with ABSTAIN_THRESHOLD = 0.62:
//   * a question sharing a topic with a passage lands at distance ~0.05-0.45
//     (found, and the expected line is in the top three);
//   * a question sharing no topic lands at distance ~0.9-1.0 (abstained).

/** The model's dimension: the `vector(1024)` column must match it (practice q.8). */
export const EMBEDDING_DIM = 1024;

/** Abstain threshold, on cosine DISTANCE (see src/embed.ts for the tuning). */
export const ABSTAIN_THRESHOLD = 0.62;

// Topic axes: a question and a passage that share a topic word point the
// same way. A topic is a SUBSTRING match ("returned" counts as "return"), so
// the basis stays short while covering the policies' vocabulary (see
// db/policies.json). All topic axes have weight 1.0.
const TOPIC_BASIS = [
  "discount",
  "return",
  "credit",
  "payment",
  "invoice",
  "terms",
  "net",
  "warranty",
  "storage",
  "cold",
  "vaccine",
];

const STOP_WORDS = new Set([
  "the", "and", "are", "not", "for", "that", "with", "when", "each", "any",
  "all", "may", "its", "our", "you", "your", "has", "have", "what", "does",
  "how", "only", "their", "who", "can",
]);

// Per distinct content word: far below a topic axis, so the topic decides the
// direction and the words break ties (which rule among the same-topic ones
// ranks first).
const WORD_WEIGHT = 0.5;

/** Deterministic, network-free stand-in for bge-m3. Returns EMBEDDING_DIM numbers. */
export function deterministicEmbed(text) {
  const lower = text.toLowerCase();
  const vec = new Array(EMBEDDING_DIM).fill(0);

  // 1) Topic bumps: the dominant direction.
  for (const topic of TOPIC_BASIS) {
    if (!lower.includes(topic)) continue;
    let seed = 0;
    for (const ch of topic) seed = (seed * 31 + ch.charCodeAt(0)) & 0x7fffffff;
    for (let i = 0; i < 8; i++) vec[(seed + i * 7) & (EMBEDDING_DIM - 1)] += 1.0;
  }

  // 2) A small word fingerprint: distinct rules get distinct vectors, but at a
  //    weight far below a topic axis, so the topic still decides the direction.
  const words = Array.from(
    new Set(lower.split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !STOP_WORDS.has(w)))
  ).sort();
  for (const w of words) {
    let h = 0;
    for (const ch of w) h = (h * 33 + ch.charCodeAt(0)) & 0x7fffffff;
    vec[h & (EMBEDDING_DIM - 1)] += WORD_WEIGHT;
  }

  // Normalise to a unit vector: cosine distance then depends on direction
  // only, which is what pgvector's `<=>` wants.
  const norm = Math.sqrt(vec.reduce((s, v) => s + v * v, 0)) || 1;
  return vec.map((v) => v / norm);
}

/** Cosine distance in [0, 2]; 0 is the same direction, 1 is orthogonal. */
export function cosineDistance(a, b) {
  let dot = 0;
  let na = 0;
  let nb = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  if (denom === 0) return 1; // no direction -> treat as the farthest
  return 1 - dot / denom;
}

/**
 * Rank passages against a query vector, keeping only those within `threshold`
 * distance, top-k by closeness. This is the in-process mirror of the search
 * SQL in src/index.ts (`ORDER BY embedding <=> $1 LIMIT 3`); it lets the
 * retrieval eval and the unit tests run the same ranking with no database.
 * The company isolation itself is enforced by Postgres row-level security,
 * not here — a search only ever receives one company's passages.
 */
export function searchByMeaning(passages, queryVec, threshold = ABSTAIN_THRESHOLD, k = 3) {
  const scored = passages
    .map((p) => ({ p, distance: cosineDistance(queryVec, p.embedding) }))
    .filter((s) => s.distance < threshold)
    .sort((a, b) => a.distance - b.distance)
    .slice(0, k);
  return {
    abstained: scored.length === 0,
    threshold,
    hits: scored.map(({ p, distance }) => ({
      document: p.document,
      line: p.line,
      content: p.content,
      similarity: Math.round((1 - distance) * 100) / 100,
    })),
  };
}
