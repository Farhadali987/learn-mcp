import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";
import {
  deterministicEmbed,
  cosineDistance,
  searchByMeaning,
  EMBEDDING_DIM,
  ABSTAIN_THRESHOLD,
  type Passage,
} from "../src/embed.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, "..");

const indexContent = readFileSync(resolve(root, "src/index.ts"), "utf-8");
const embedContent = readFileSync(resolve(root, "src/embed.ts"), "utf-8");
const migration005 = readFileSync(resolve(root, "db/migrations/005_semantic_search.sql"), "utf-8");

describe("Step 08: semantic search & pgvector (unit & static checks)", () => {
  it("uses the same bge-m3 1,024-dim model, and fails loudly on dimension mismatch", () => {
    expect(EMBEDDING_DIM).toBe(1024);
    expect(embedContent).toMatch(/@cf\/baai\/bge-m3/);
    expect(embedContent).toMatch(/nums\.length !== EMBEDDING_DIM/);
    expect(embedContent).toMatch(/throw new Error\(\s*`Embedding model returned/);
  });

  it("deterministic test embedder returns unit vectors of exactly EMBEDDING_DIM numbers", () => {
    const vec1 = deterministicEmbed("What discount can I give a new customer?");
    expect(vec1).toHaveLength(EMBEDDING_DIM);
    expect(vec1.every((n) => typeof n === "number" && !Number.isNaN(n))).toBe(true);

    // Magnitude must be 1.0 (unit vector) so cosine distance <=> works
    const norm = Math.sqrt(vec1.reduce((s, v) => s + v * v, 0));
    expect(norm).toBeCloseTo(1.0, 5);

    // Is deterministic: same text -> same vector
    const vec2 = deterministicEmbed("What discount can I give a new customer?");
    expect(cosineDistance(vec1, vec2)).toBeCloseTo(0.0, 5);
  });

  it("searchByMeaning ranks identical/topic-matching passages first and abstains below threshold", () => {
    const passages: Passage[] = [
      {
        document: "discounts",
        line: 1,
        content: "Discounts above 10 percent need approval.",
        embedding: deterministicEmbed("Discounts above 10 percent need approval."),
      },
      {
        document: "returns",
        line: 1,
        content: "Items may be returned within 30 days for credit.",
        embedding: deterministicEmbed("Items may be returned within 30 days for credit."),
      },
    ];

    const qMatched = deterministicEmbed("What discount can I give?");
    const resMatched = searchByMeaning(passages, qMatched, ABSTAIN_THRESHOLD, 3);
    expect(resMatched.abstained).toBe(false);
    expect(resMatched.hits.length).toBeGreaterThanOrEqual(1);
    expect(resMatched.hits[0].document).toBe("discounts");

    const qOffTopic = deterministicEmbed("What is the weather in Chicago tomorrow?");
    const resOffTopic = searchByMeaning(passages, qOffTopic, ABSTAIN_THRESHOLD, 3);
    expect(resOffTopic.abstained).toBe(true);
    expect(resOffTopic.hits).toHaveLength(0);
  });

  it("enforces tenant isolation: search tools run inside forTenant under forced RLS", () => {
    // 1. Policy table migration enables AND forces RLS
    expect(migration005).toMatch(/ALTER TABLE policy_documents ENABLE ROW LEVEL SECURITY/);
    expect(migration005).toMatch(/ALTER TABLE policy_passages  ENABLE ROW LEVEL SECURITY/);
    expect(migration005).toMatch(/ALTER TABLE policy_documents FORCE ROW LEVEL SECURITY/);
    expect(migration005).toMatch(/ALTER TABLE policy_passages  FORCE ROW LEVEL SECURITY/);

    // 2. Policy policies check tenant_id
    expect(migration005).toMatch(/org_id = current_setting\('app\.tenant_id', true\)/);

    // 3. search_sales_policy runs inside forTenant transaction
    const policySearchBlock = indexContent.slice(indexContent.indexOf('"search_sales_policy"'));
    expect(policySearchBlock).toMatch(/withPool\(\(pool\)\s*=>\s*forTenant\(pool,\s*orgId/);

    // 4. find_products runs inside forTenant transaction
    const findProductsBlock = indexContent.slice(indexContent.indexOf('"find_products"'));
    expect(findProductsBlock).toMatch(/withPool\(\(pool\)\s*=>\s*forTenant\(pool,\s*orgId/);

    // 5. add_policy_document runs inside forTenant transaction and is admin-only
    const addDocBlock = indexContent.slice(indexContent.indexOf('"add_policy_document"'));
    expect(addDocBlock).toMatch(/role !== "admin"/);
    expect(addDocBlock).toMatch(/withPool\(\(pool\)\s*=>\s*forTenant\(pool,\s*orgId/);

    // 6. No tool input carries org_id or user_id
    expect(indexContent).not.toMatch(/org_?id:\s*z\./i);
    expect(indexContent).not.toMatch(/user_?id:\s*z\./i);
  });
});
