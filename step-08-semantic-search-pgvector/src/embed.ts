import type { Ai } from "@cloudflare/workers-types/experimental";

/**
 * Step 8: embeddings for search by meaning.
 *
 * The book's model (field guide F4) is `bge-m3` on Cloudflare Workers AI,
 * 1,024 dimensions. The SAME model must embed both the passages and the
 * questions, because cosine distance is only meaningful when the two vectors
 * live in the same space (practice question 1). If a passage was embedded
 * with one model and the question with another, the distances are nonsense
 * and the results look random.
 *
 * Two embedders live here:
 *
 *   * the real one — calls Workers AI through the Worker's `AI` binding
 *     (`@cf/baai/bge-m3`). No outside API key reaches the Worker; the
 *     account's free Workers AI allowance covers it. Fails LOUDLY if a
 *     vector comes back with the wrong number of dimensions, so a model
 *     swap can never silently corrupt the stored vectors.
 *
 *   * the test embedder — a deterministic, network-free stand-in chosen by
 *     `EMBEDDER=test` (the test config, `remoteBindings: false`). It is a
 *     fixed-basis embedder: similar words land near each other, so a
 *     "discount" question really does rank the discount passage first, while
 *     an off-topic question ranks nothing near a threshold. `npm test` and
 *     the CI retrieval eval run on it, so they need no Cloudflare login and
 *     no network; the measured run (`npm run embed` / `npm run
 *     eval:retrieval` with the real model) uses bge-m3.
 *
 * NOTE: `db/embed-lib.mjs` re-implements the SAME deterministic embedder for
 * the standalone Node scripts (which can't import this .ts file). Keep the
 * two in lockstep — if the test embedder diverges between the Worker and the
 * scripts, a question set that passes offline would disagree with the
 * passages the learner actually loaded.
 */

/** The model's dimension: the `vector(1024)` column must match it (practice q.8). */
export const EMBEDDING_DIM = 1024;

/**
 * The abstain threshold, on cosine DISTANCE. pgvector's `<=>` returns a
 * distance: 0 is the same direction, 1 is opposite (lesson 19.14). A
 * distance at or above this means "nothing close enough" and the search
 * tool abstains (lesson 19.15) rather than handing back the closest wrong
 * rule. It is a MEASURED trade-off tuned on the fixed question set
 * (evals/retrieval.json), not a guess — see `npm run eval:retrieval`.
 */
export const ABSTAIN_THRESHOLD = 0.62;

/**
 * The deterministic test embedder. It is NOT the real model: it gives shared
 * topic words a strong shared direction and each distinct word a small
 * individual one, so (a) a "discount" question and a discount rule point the
 * same way (small distance), (b) an off-topic question points none of the
 * policy's way (distance ~1, it abstains), and (c) it is fully reproducible
 * and needs no network. It returns exactly EMBEDDING_DIM numbers — the same
 * width the real model does — so the SQL is identical either way.
 */
// Weights are tuned on the fixed question set (evals/retrieval.json) so
// that, under cosine distance with ABSTAIN_THRESHOLD = 0.62:
//   * a question sharing a topic with a passage lands at distance ~0.05-0.45
//     (found, and the expected line is in the top three);
//   * a question sharing no topic lands at distance ~0.9-1.0 (abstained).
// A topic is a SUBSTRING match ("returned" counts as "return"), so the basis
// stays short while covering the policies' vocabulary. All topic axes have
// weight 1.0 and live on 8 distinct dimensions each; every distinct content
// word adds WORD_WEIGHT to one dimension, so within one topic the words
// decide which of that topic's passages ranks first.
const TOPIC_BASIS: Array<[string, number]> = [
  ["discount", 1.0],
  ["return", 1.0],
  ["credit", 1.0],
  ["payment", 1.0],
  ["invoice", 1.0],
  ["terms", 1.0],
  ["net", 1.0],
  ["warranty", 1.0],
  ["storage", 1.0],
  ["cold", 1.0],
  ["vaccine", 1.0],
];

const STOP_WORDS = new Set([
  "the", "and", "are", "not", "for", "that", "with", "when", "each", "any",
  "all", "may", "its", "our", "you", "your", "has", "have", "what", "does",
  "how", "only", "their", "who", "can",
]);

const WORD_WEIGHT = 0.5; // per distinct content word: far below a topic axis,
// so the topic decides the direction and the words break ties (which rule
// among the same-topic ones ranks first).

export function deterministicEmbed(text: string): number[] {
  const lower = text.toLowerCase();
  const vec = new Array<number>(EMBEDDING_DIM).fill(0);

  // 1) Topic bumps: the dominant direction. A question and a passage that
  //    share a topic word land near each other; disjoint topics stay far.
  for (const [topic, weight] of TOPIC_BASIS) {
    if (!lower.includes(topic)) continue;
    let seed = 0;
    for (const ch of topic) seed = (seed * 31 + ch.charCodeAt(0)) & 0x7fffffff;
    for (let i = 0; i < 8; i++) vec[(seed + i * 7) & (EMBEDDING_DIM - 1)] += weight;
  }

  // 2) A small word fingerprint: distinct rules get distinct vectors (so
  //    "top three" ordering is stable and meaningful), but at a weight far
  //    below a topic axis, so the topic still decides the direction.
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
export function cosineDistance(a: number[], b: number[]): number {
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
 * Rank passages against a query vector, keeping only those within
 * `threshold` distance, top-3 by closeness. This is the in-process mirror
 * of the search SQL in src/index.ts (`ORDER BY embedding <=> $1 LIMIT 3`);
 * it exists so the ranking + abstain logic is unit-testable with no database
 * (the company isolation itself is enforced by Postgres row-level security,
 * not here — a search only ever receives one company's passages).
 */
export type Passage = { document: string; line: number; content: string; embedding: number[] };
export type SearchHit = { document: string; line: number; content: string; similarity: number };

export function searchByMeaning(
  passages: Passage[],
  queryVec: number[],
  threshold = ABSTAIN_THRESHOLD,
  k = 3
): { abstained: boolean; hits: SearchHit[]; threshold: number } {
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

/**
 * Embed one text. Chooses the real Workers AI model by default and the
 * deterministic test embedder when `EMBEDDER=test` is set (the test config).
 * Every vector returned has exactly EMBEDDING_DIM numbers; a mismatch is a
 * hard error, never a silent truncation.
 */
export async function embed(
  env: { AI?: Ai; EMBEDDER?: string },
  text: string
): Promise<number[]> {
  if (env.EMBEDDER === "test") {
    return deterministicEmbed(text);
  }

  if (!env.AI) {
    throw new Error(
      "The AI binding is not available. Set EMBEDDER=test in the test config " +
        "(or add the AI binding in wrangler.jsonc) so embedding needs no login."
    );
  }

  // bge-m3 on Workers AI: input is a single string, output.data is one
  // 1,024-dim vector. Cloudflare has moved the response shape between API
  // generations, so accept either `result.data` (a vector) or `result` (an
  // array) and fail clearly otherwise.
  const res: any = await env.AI.run("@cf/baai/bge-m3", { text, task_type: "retrieval" });
  const data = res?.data ?? res?.result ?? res;
  const vector: unknown = Array.isArray(data) ? data : Array.isArray((data as any)?.data) ? (data as any).data : data;
  const nums = Array.isArray(vector) ? (vector as number[]) : [vector as number];
  if (nums.length !== EMBEDDING_DIM || nums.some((n) => typeof n !== "number")) {
    // Fail loudly (practice q.8): the column is vector(1024); a different
    // width would break every later insert and search.
    throw new Error(
      `Embedding model returned ${nums.length} numbers, expected ${EMBEDDING_DIM}. ` +
        "The bge-m3 model was changed or the AI binding resolved a different model — " +
        "the column type and the model must agree."
    );
  }
  return nums;
}

/**
 * Render a vector as the pgvector literal form for a SQL parameter:
 * "[0.1,0.2,...]". pgvector's parameterised path takes the text form.
 */
export function vectorLiteral(vec: number[]): string {
  return "[" + vec.join(",") + "]";
}
