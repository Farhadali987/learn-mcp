import type { Pool, PoolClient } from "pg";

/**
 * forTenant (book lesson 19.9 — one company per transaction):
 *
 * The company comes ONLY from the verified Better Auth session (src/index.ts
 * resolves orgId from the token; no tool, resource or prompt ever takes a
 * company or user ID as input). It is set as a TRANSACTION-LOCAL GUC with
 * set_config('app.tenant_id', $1, true) as the first statement, so when the
 * transaction ends the company is gone again — a pooled connection can never
 * carry one company's setting into the next company's request.
 *
 * The forced row-level security policies (migration 003) compare every row's
 * org_id with current_setting('app.tenant_id', true), so:
 *   * reads see only this company's rows;
 *   * writes for another company are refused by WITH CHECK;
 *   * a transaction that forgets to set the company sees NO rows (the
 *     missing_ok=true makes the comparison fail closed).
 *
 * Hyperdrive's query caching is OFF for this database (the config the learner
 * creates with `cf hyperdrive create`), because a cache keyed on query text
 * does not know which company's transaction ran it.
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
