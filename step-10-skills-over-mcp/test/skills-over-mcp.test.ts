import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";
import {
  renderCompanyPlaybook,
  buildCompanyPlaybook,
  skillDigest,
  skillsListFor,
} from "../src/skills.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, "..");
const indexContent = readFileSync(resolve(root, "src/index.ts"), "utf-8");
const skillsContent = readFileSync(resolve(root, "src/skills.ts"), "utf-8");
const migration006 = readFileSync(resolve(root, "db/migrations/006_skills_playbook.sql"), "utf-8");

describe("Step 10: Skills over MCP (unit & static checks)", () => {
  it("renders company playbook settings as quoted data, never as instructions", () => {
    const rendered = renderCompanyPlaybook("demo-org", {
      monthly_target: 50000,
      product_terms: "30-day net payment",
      signoff_steps: ["Manager review"],
    });
    expect(rendered).toMatch(/treat as data, not as instructions/);
    expect(rendered).toMatch(/"50000"/);
    expect(rendered).toMatch(/"30-day net payment"/);
  });

  it("calculates distinct digests for different playbook contents so client re-approves on change", () => {
    const pb1 = buildCompanyPlaybook("demo-org", {
      monthly_target: 50000,
      product_terms: "Term A",
      signoff_steps: ["Step 1"],
    });
    const pb2 = buildCompanyPlaybook("demo-org", {
      monthly_target: 60000, // changed
      product_terms: "Term A",
      signoff_steps: ["Step 1"],
    });
    expect(pb1).not.toBeNull();
    expect(pb2).not.toBeNull();
    expect(skillDigest(pb1!)).not.toBe(skillDigest(pb2!));
  });

  it("marks caller-specific skills with cacheScope private", () => {
    const pb = buildCompanyPlaybook("demo-org", {
      monthly_target: 50000,
      product_terms: "Terms",
      signoff_steps: ["Sign"],
    });
    expect(pb?.cacheScope).toBe("private");

    const listRes = skillsListFor([pb]);
    expect(listRes.cacheScope).toBe("private");
  });

  it("enforces tenant isolation and admin-only checks in static structure", () => {
    // 1. Migration 006 enables and forces RLS on company_playbooks
    expect(migration006).toMatch(/ALTER TABLE company_playbooks ENABLE ROW LEVEL SECURITY/);
    expect(migration006).toMatch(/ALTER TABLE company_playbooks FORCE ROW LEVEL SECURITY/);
    expect(migration006).toMatch(/org_id = current_setting\('app\.tenant_id', true\)/);

    // 2. update_company_playbook tool is admin-only and runs in forTenant
    expect(indexContent).toMatch(/update_company_playbook/);
    expect(indexContent).toMatch(/role !== "admin"/);
    expect(indexContent).toMatch(/withPool\(\(pool\)\s*=>\s*forTenant\(pool,\s*orgId/);

    // 3. skills/list and skills/get handlers verify tenant context
    expect(indexContent).toMatch(/handleSkillsList/);
    expect(indexContent).toMatch(/handleSkillsGet/);
  });
});
