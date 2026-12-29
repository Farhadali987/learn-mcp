import { Pool } from "pg";
import type { Hyperdrive } from "@cloudflare/workers-types/experimental";

/**
 * The tenant router: the ONE place that turns a tenant context into the
 * right database pool. No tool code knows which tier it is using — it just
 * calls `poolFor(ctx)`.
 *
 *   * shared tier     -> the shared Hyperdrive pool (HYPERDRIVE) with forced
 *                        row-level security; the company is set per
 *                        transaction by forTenant (lesson 19.9).
 *   * enterprise tier -> that company's own Hyperdrive pool
 *                        (HYPERDRIVE_DEDICATED), pointing at its own
 *                        dedicated Neon database with the SAME numbered
 *                        migrations applied (TENANCY.md).
 *
 * The tier comes from the `tenants` table (migration 004), looked up on the
 * SHARED pool: the tenants table is the router's own lookup, readable by the
 * connector role, and it names no business data.
 *
 * Both pools are created with query caching OFF at config-creation time
 * (hyperdrive.json / hyperdrive-dedicated.json): a cache keyed on query
 * text does not know which company's transaction ran it, so it could hand
 * one company's rows to another (lesson 19.10). That matters most for the
 * step-8 semantic searches: a cached cosine-distance result from company A
 * must never be handed to company B.
 *
 * In local development, wrangler points each Hyperdrive binding at the
 * HYPERDRIVE_LOCAL_DEV_CONN_STRING / HYPERDRIVE_DEDICATED_LOCAL_DEV_CONN_STRING
 * values in .dev.vars, so `npm run dev` reaches the dev branches.
 */
let sharedPool: Pool | undefined;
let dedicatedPool: Pool | undefined;
let tenantLookup: Map<string, "shared" | "enterprise"> | undefined;

export function getSharedPool(env: { HYPERDRIVE: Hyperdrive }): Pool {
  if (!sharedPool) sharedPool = new Pool({ connectionString: env.HYPERDRIVE.connectionString });
  return sharedPool;
}

export function getDedicatedPool(env: { HYPERDRIVE_DEDICATED: Hyperdrive }): Pool {
  if (!dedicatedPool) dedicatedPool = new Pool({ connectionString: env.HYPERDRIVE_DEDICATED.connectionString });
  return dedicatedPool;
}

/**
 * Resolve a company's tier from the tenants table (cached for the request's
 * lifetime — the table changes only when a company changes tiers). Returns
 * "shared" for any company not in the table, so a new company works before
 * anyone adds its row.
 */
export async function resolveTier(
  env: { HYPERDRIVE: Hyperdrive },
  orgId: string
): Promise<"shared" | "enterprise"> {
  const pool = getSharedPool(env);
  if (!tenantLookup) {
    const rows = await pool.query<{ org_id: string; tier: "shared" | "enterprise" }>(
      "SELECT org_id, tier FROM tenants"
    );
    tenantLookup = new Map(rows.rows.map((r) => [r.org_id, r.tier]));
  }
  return tenantLookup.get(orgId) ?? "shared";
}

/** Forget the cached tier lookup (tests, and after a tier change). */
export function resetTenantLookup(): void {
  tenantLookup = undefined;
}

/**
 * The router: pick the pool for a company. Tools call this, then call
 * forTenant(pool, orgId, fn) — the same call, whatever tier. The step-8
 * semantic-search tools call it the same way, so a search for an
 * enterprise company reaches that company's own database and only its
 * passages (the forced policies in migration 005 apply inside the silo too).
 */
export async function poolFor(
  env: { HYPERDRIVE: Hyperdrive; HYPERDRIVE_DEDICATED: Hyperdrive },
  orgId: string
): Promise<Pool> {
  const tier = await resolveTier(env, orgId);
  return tier === "enterprise" ? getDedicatedPool(env) : getSharedPool(env);
}

/**
 * The role every pool connects as must be the least-privilege connector
 * role created in migration 003 (step08_connector here): it can read and
 * write the business rows — and, from step 8, the policy documents and
 * their passages — but cannot change the schema, cannot TRUNCATE, and has
 * no BYPASSRLS, so the forced row-level security policies always apply —
 * in the dedicated database too.
 */
