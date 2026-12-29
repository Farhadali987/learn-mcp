-- Migration 005: search by meaning with pgvector (Step 8).
--
-- Passages and product descriptions are EMBEDDINGS of business data, so they
-- live in the SAME tables, under the SAME forced row-level security, as the
-- rest of the company's rows (book lessons 19.13-19.15). A search by meaning
-- adds no new way for one company to see another's documents: the forced
-- tenant policies from migration 003 apply to these tables too, and the
-- search tools run inside forTenant, so app.tenant_id is set per transaction
-- and the query sees only the caller's passages.
--
-- The embeddings model is bge-m3 on Workers AI (field guide F4), 1,024
-- dimensions. The column is vector(1024) to MATCH the model: a width
-- mismatch would break every insert and search, and the Worker's embed()
-- helper fails loudly if the model ever returns a different number of
-- dimensions (src/embed.ts).
--
-- Neon ships pgvector as an extension. `CREATE EXTENSION IF NOT EXISTS` in
-- a migration runs as the OWNER role (the migration/seed role), not the
-- least-privilege connector — the connector only reads and writes rows
-- afterwards, and that is all the GRANTs below give it.
CREATE EXTENSION IF NOT EXISTS vector;
-- The search-by-words half (a trigram GIN index on rule text) needs pg_trgm;
-- it is optional but costs nothing, and makes hybrid search a query, not a rewrite.
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- One row per policy document: the company's current version. A company can
-- hold several documents (discounts, returns, credit terms, cold storage…).
-- document_id is the short id an admin passes to add_policy_document
-- ("discounts"); re-adding it bumps the version.
CREATE TABLE IF NOT EXISTS policy_documents (
  org_id      TEXT NOT NULL,
  document_id TEXT NOT NULL,
  title       TEXT NOT NULL,
  version     INT  NOT NULL DEFAULT 1,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, document_id)
);

-- One row per RULE (one passage): the rule's text and its embedding.
-- (org_id, document_id, line) is the key, so each rule cites a specific
-- document AND line — that is the citation search_sales_policy returns
-- (lesson 19.15). line is the 1-based index of the rule in the document.
CREATE TABLE IF NOT EXISTS policy_passages (
  org_id     TEXT NOT NULL,
  document   TEXT NOT NULL,              -- policy_documents.document_id
  line       INT  NOT NULL,
  content    TEXT NOT NULL,
  embedding  vector(1024),
  PRIMARY KEY (org_id, document, line),
  CONSTRAINT policy_passages_doc_exists
    FOREIGN KEY (org_id, document) REFERENCES policy_documents (org_id, document_id) ON DELETE CASCADE
);

-- Search by words still matters for codes and names that embeddings miss
-- (book lesson 19.14): a trigram GIN index on the rule text. Hybrid search
-- (words + meaning, merged) is earned only if the question set shows it helps;
-- the index is what makes the words half of it fast.
CREATE INDEX policy_passages_content_trgm
  ON policy_passages USING gin (content gin_trgm_ops);

-- Product descriptions (one plain sentence per sample product, written in
-- this migration) plus their embedding, so find_products can locate a
-- product by what it is FOR ("something for keeping vaccines cold").
ALTER TABLE products
  ADD COLUMN IF NOT EXISTS description TEXT,
  ADD COLUMN IF NOT EXISTS description_embedding vector(1024);

-- Sample descriptions for the demo company's catalogue. Each is one plain
-- sentence a sales rep would say, so a meaning search ranks it by use-case,
-- not by name. (The learner's own seeded products get descriptions the same
-- way; these keep the demo company's searches demonstrable.)
--
-- The migration runs as the OWNER role, but migration 003 already FORCED
-- row-level security on products: without a company set, even the owner
-- sees and writes NOTHING (failing closed). So the seed sets the company
-- for this session, scoped to demo-org, and clears it afterwards — exactly
-- the one-company-per-transaction rule, in session form for a migration.
SELECT set_config('app.tenant_id', 'demo-org', false);

UPDATE products SET description = CASE name
  WHEN 'Steel Sheet 3mm' THEN 'Galvanised steel sheet, 3mm thick, for building and roofing work.'
  WHEN 'Paint Blue 20L' THEN 'Blue trade paint, 20 litre tin, for interior and exterior walls.'
  WHEN 'Pipe 10mm' THEN 'Small-bore 10mm pipe, for light plumbing and fittings.'
  WHEN 'Bolt M10' THEN 'M10 bolts, general fastening for assembly and repair.'
  WHEN 'Hinge 150mm' THEN '150mm hinges for doors and cabinets.'
  WHEN 'Screws Box 100' THEN 'A box of 100 general-purpose screws.'
  WHEN 'Cable Roll 100m' THEN 'A 100 metre roll of electrical cable for wiring runs.'
  WHEN 'Paint Red 5L' THEN 'Red trade paint, 5 litre tin, for small jobs and touch-ups.'
  WHEN 'Pipe 25mm' THEN '25mm pipe for water supply and drainage runs.'
  ELSE NULL
END
WHERE org_id = 'demo-org' AND description IS NULL;

-- Cold-storage example, so find_products has a use-case answer: a vaccine
-- fridge is the product a "keep vaccines cold" search should find.
INSERT INTO products (org_id, product_id, name, category_id, price, stock_qty, description)
SELECT 'demo-org',
       COALESCE(MAX(product_id), 0) + 1,
       'Vaccine Fridge 200L',
       (SELECT category_id FROM categories WHERE org_id = 'demo-org' AND name = 'Hardware'),
       1850.00, 6,
       'A 200 litre refrigerated storage unit that keeps vaccines and temperature-sensitive stock cold.'
WHERE NOT EXISTS (
  SELECT 1 FROM products WHERE org_id = 'demo-org' AND name = 'Vaccine Fridge 200L'
)
ON CONFLICT (org_id, product_id) DO NOTHING;

-- The seed is done: drop the session-level company again, so this setting
-- never rides on the pooled connection into a later statement (lesson 19.9).
-- An empty string makes current_setting('app.tenant_id') fail closed for
-- everything that follows.
SELECT set_config('app.tenant_id', '', false);

-- ── Forced row-level security on the new tables, exactly like step 6/7 ────
ALTER TABLE policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_passages  ENABLE ROW LEVEL SECURITY;
ALTER TABLE products         ENABLE ROW LEVEL SECURITY;  -- already on from migration 003; idempotent
ALTER TABLE policy_documents FORCE ROW LEVEL SECURITY;
ALTER TABLE policy_passages  FORCE ROW LEVEL SECURITY;

CREATE POLICY policy_documents_tenant ON policy_documents
  FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

CREATE POLICY policy_passages_tenant ON policy_passages
  FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The connector role reads and writes the passages and product
-- descriptions, but never TRUNCATE (RLS does not apply to TRUNCATE) and
-- never the schema — the same least-privilege rule as the business tables.
GRANT SELECT, INSERT, UPDATE ON policy_documents TO step08_connector;
GRANT SELECT, INSERT, UPDATE, DELETE ON policy_passages TO step08_connector;
GRANT SELECT, UPDATE ON products TO step08_connector;

-- A small company holds dozens of passages, so a plain sequential scan of
-- the company's rows is exact and fast — that is the right plan here. An
-- HNSW index earns its keep only once a single company's passages reach
-- tens of thousands (then `EXPLAIN` stops choosing the scan). Until then the
-- index is optional; the step's EXPLAIN check documents the current plan.
-- (Add it, when it matters, as:
--   CREATE INDEX policy_passages_hnsw ON policy_passages
--     USING hnsw (embedding vector_cosine_ops);
-- )
