import type { Pool, PoolClient } from "pg";

/**
 * One tenant context per request (book lesson 18.10).
 *
 * The company comes ONLY from the verified Better Auth token: the user picks
 * it when they connect, and a token speaks for one company for its whole
 * life. Membership and role are re-checked against the database on EVERY
 * request, so a removed member or a demoted admin loses access on the next
 * call (lesson 18.14). No tool, resource or prompt ever takes a company or
 * user ID as input.
 */
export type TenantContext = {
  /** The verified company id (org), from the token. */
  orgId: string;
  /** The verified user id, from the token. */
  userId: string;
  /** The user's CURRENT role in the company, re-checked from the DB each request. */
  role: "admin" | "member";
  /** The isolation tier, looked up in the tenants table by the router. */
  tier: "shared" | "enterprise";
};

/**
 * Tenant envelope for background work (queue messages, Workflow params,
 * tasks and events — steps 12 to 16). A handler re-checks the user's current
 * membership and role in the database right before each consequential
 * action, because rights can change while the work runs (AGENTS.md).
 */
export type TenantEnvelope = {
  orgId: string;
  userId: string;
  /** The request that started the work; the audit log names it. */
  requestId: string;
};

/**
 * Build a KV key that starts with the company, so two companies can never
 * share an entry (lesson 18.12). Example: org:<orgId>:settings.
 */
export function tenantKey(ctx: Pick<TenantContext, "orgId">, ...parts: string[]): string {
  const safe = parts.map((p) => p.replace(/:/g, "_")); // ":" would end the company's namespace
  return `org:${ctx.orgId}:${safe.join(":")}`;
}

/**
 * Build a Durable Object name from the verified company AND user ids
 * (never from tool input): org:<orgId>:user:<userId>. Company-wide objects
 * use the company id alone: org:<orgId>.
 */
export function tenantObjectName(ctx: Pick<TenantContext, "orgId" | "userId">, companyWide = false): string {
  return companyWide ? `org:${ctx.orgId}` : `org:${ctx.orgId}:user:${ctx.userId}`;
}

/**
 * forTenant (book lesson 19.9 — one company per transaction):
 *
 * Sets the company as a TRANSACTION-LOCAL GUC with
 * set_config('app.tenant_id', $1, true) as the first statement, so when the
 * transaction ends the company is gone again — a pooled connection can never
 * carry one company's setting into another company's request.
 *
 * The forced row-level security policies (migration 003, and the pgvector
 * tables in migration 005) compare every row's org_id with
 * current_setting('app.tenant_id', true), so:
 *   * reads see only this company's rows — including its passages and
 *     product descriptions (step 8);
 *   * writes for another company are refused by WITH CHECK;
 *   * a transaction that forgets to set the company sees NO rows (the
 *     missing_ok=true makes the comparison fail closed).
 *
 * The caller passes the pool chosen by the tenant router (src/neon.ts):
 * shared-tier companies get the shared pool, an enterprise company its own.
 * Tools never see the difference.
 */
export async function forTenant<T>(
  pool: Pool,
  orgId: string,
  fn: (client: PoolClient) => Promise<T>
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // true = is_local: the setting exists only inside this transaction.
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}
