# Step 08 — Notes

> Fill this in as you build. It starts with your live `/mcp` URL and ends with
> your three-line reflection. Screenshots (`claude.png`, `chatgpt.png`) go in
> this folder. Never commit secrets here.

## Live server

- **`/mcp` URL:** `https://learn-mcp-step-08.<YOUR-ACCOUNT>.workers.dev/mcp`
  (paste yours after `npm run deploy`)
- **Worker name:** `learn-mcp-step-08`
- **Neon branch:** `step08` (shared tier); dedicated company on its own database
- **Auth DB (D1):** `learn_mcp_step_08_auth`

## What I built

- **Migration `005_semantic_search.sql`:** enabled pgvector + pg_trgm; created
  `policy_documents` and `policy_passages` (`org_id`, document, line, text,
  `embedding vector(1024)`), a trigram index on rule text, and a
  `description` + `description_embedding` column on `products`. Forced
  row-level security on the new tables, exactly like step 6.
- **`src/embed.ts`:** `embed()` calls `@cf/baai/bge-m3` on Workers AI (1,024
  dims) through the `AI` binding and fails loudly on a width mismatch; a
  deterministic **test embedder** (`EMBEDDER=test`) so unit tests and the CI
  retrieval eval run with no network.
- **Three tools:**
  - `search_sales_policy` (read-only) — embeds the question, returns the 3
    nearest passages for the signed-in company only, with document + line +
    similarity, or `abstained: true` telling the model the policies don't
    cover it.
  - `find_products` (read-only) — finds products by what they are FOR.
  - `add_policy_document` (admin only) — splits a document into one passage
    per rule, embeds each, and replaces the previous version in one
    transaction.
- **`evals/retrieval.json` + `npm run eval:retrieval`:** a fixed set of
  twelve questions (six per company, five answered + one off-topic). The
  offline gate (`eval:retrieval:test`) must stay 100% on found-in-top-three
  **and** correct abstention.

## What I did by hand

- Created the `step08` Neon branch from the previous step's branch, and a
  dedicated database for the enterprise-tier company.
- Created the two Hyperdrive configs (shared + dedicated, query caching
  off) with `npx cf hyperdrive create` and pasted only their ids into
  `wrangler.jsonc`.
- Set the deployed secrets (`HYPERDRIVE`, `HYPERDRIVE_DEDICATED`,
  `WORKERS_AI_API_TOKEN`, …) with `cf workers secrets update`, run in my own
  terminal — no key entered the chat.
- Ran `npm run db:migrate`, `npm run db:seed`, `npm run embed`, then deployed.
- Recorded the cross-tenant matrix in `TENANCY.md`.

## Retrieval numbers

- **Threshold chosen:** `0.62` (cosine DISTANCE) in `src/embed.ts`.
- **Offline gate (`npm run eval:retrieval:test`):** found 10/10 in top-3,
  correctly abstained 2/2 (both companies).
- **Measured run (`npm run eval:retrieval`):**
  found ___/10 in top-3 · correctly abstained ___/2 — threshold scanned at
  0.15 / 0.30 / 0.45 / 0.60 / 0.62 / 0.70 / 0.80; the clean threshold was
  ______.
- **Hybrid (search-by-words beside meaning):** tried for the three
  product-code questions. It ______ (helped / did not), so I
  ______ (kept / dropped) it.

## Tenant isolation

- Passages and embeddings live under **forced** row-level security, in the
  same tables and the same policies as every other business row (migration
  005). Every search tool runs inside `forTenant` (the company is set per
  transaction, never taken from tool input), so a search for one company
  **never** returns another company's passage — including the dedicated-tier
  company, whose own database runs the same policies.
- The unit test `test/semantic-search.test.ts` proves this statically
  (isolation assertions) and in-memory (cross-company ranking / abstain);
  `db/rls-data-matrix.mjs` and `db/cross-tenant-matrix.mjs` prove it live.
  Which live check caught the planted bug: _________________________.

## Practice

- `Practice: 1 A, 2 D, 3 B, 4 C, 5 B, 6 A, 7 D, 8 B, 9 C, 10 D, 11 D, 12 C, 13 C, 14 A, 15 A`
  (write your own before opening the answers, then correct against the key.)

## Reflection (three lines, my own words)

1. **What I learned:**
2. **What was hard, and how I got past it:**
3. **What I will learn next on my own:**

## Defence link

- (paste your up-to-five-minute project defence recording link here — it
  explains `search_sales_policy` end to end and one tenant-isolation
  decision.)

## Screenshots

- `claude.png` — a cited policy answer + an abstention in claude.ai / Claude Desktop
- `chatgpt.png` — the same, in ChatGPT (custom MCP server)
