import { Pool } from "pg";
import type { Hyperdrive } from "@cloudflare/workers-types/experimental";

/**
 * One pool per isolate, created lazily at module level from the Hyperdrive
 * binding. Hyperdrive (`env.HYPERDRIVE`) pools connections to Neon for many
 * short-lived Worker requests, so we never open one direct connection per
 * tool call — that is what exhausts the database under load.
 *
 * In local development (`npm run dev`) wrangler points the Hyperdrive binding
 * at the connection string in HYPERDRIVE_LOCAL_DEV_CONN_STRING (.dev.vars),
 * so the pool reaches your dev branch. In production the binding is created
 * against the production branch with query caching OFF — a cache that does
 * not know the transaction's company could hand one company's rows to
 * another (book lesson 19.9/19.10).
 *
 * `pg` (node-postgres) is the standard Postgres driver: it understands the
 * hyperdrive:// URL scheme the binding provides.
 */
let pool: Pool | undefined;

export function getPool(env: { HYPERDRIVE: Hyperdrive }): Pool {
  if (!pool) {
    pool = new Pool({ connectionString: env.HYPERDRIVE.url });
  }
  return pool;
}

/**
 * The role the pool connects as must be the least-privilege connector role
 * created in migration 003 (step06_connector): it can read and write the
 * business rows but cannot change the schema, cannot TRUNCATE, and has no
 * BYPASSRLS, so the forced row-level security policies always apply.
 * test/production.test.ts asserts the role's rolbypassrls is false on the
 * live branch.
 */
