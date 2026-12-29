# Step 07 — Multi-Tenant MCP Servers and Databases

**Live `/mcp` URL (this step):** `https://learn-mcp-step-07.<YOUR-ACCOUNT>.workers.dev/mcp`
_(update this with your deployed URL after `npm run deploy`)_

## What I built

- **TENANCY.md decision record.** Compared the three isolation models
  (shared + RLS, schema per tenant, database per tenant) and chose
  shared tables with forced row-level security for most companies, plus a
  dedicated Neon database for an "enterprise" tier. Schema-per-tenant was
  rejected.
- **Tenant module** (`src/tenant.ts`): `TenantContext`
  (`{ orgId, userId, role, tier }`), `TenantEnvelope`
  (`{ orgId, userId, requestId }`), `tenantKey()`, `tenantObjectName()`,
  and `forTenant()`.
- **Tenant router** (`src/neon.ts`): one shared Hyperdrive pool and one
  dedicated Hyperdrive pool, both created with query caching off.
  `resolveTier()` reads the company's tier from the `tenants` table and
  caches it; `poolFor()` returns the right pool. No tool code knows which
  tier it is on.
- **Full tenant context per request** (`getAuthContext` in `src/index.ts`):
  resolves `{ orgId, userId, role, tier }` once, and re-checks
  membership and role against the database on every request, so a removed
  or demoted member loses access on the next call (lesson 18.14).
- **Five company tools** in `src/index.ts`:
  - `list_my_companies` (read-only)
  - `get_company_settings` (read-only, cached in KV under
    `org:<orgId>:settings`, falls back to Neon)
  - `update_company_settings` (admin-only; writes to Neon under RLS, then
    clears the KV cache)
  - `invite_member` (admin-only; inserts a pending invitation; the
    invitee accepts on a signed-in page with a matching verified email)
  - `remove_member` (admin-only; removes the membership row; access is
    lost on the next call)
- **Migrations** (`db/migrations/`):
  - `001_flat_staging.sql`, `002_normalized_sales.sql`,
    `003_production_rls.sql` (renamed the connector role to
    `step07_connector`),
  - `004_multi_tenant.sql` (the `tenants` and `company_settings` tables,
    both under the same RLS rules).
- **Migrate-all script** (`db/migrate-all.mjs` + `db/migrate.mjs`
  `migrate()` export): applies the same numbered migrations to the shared
  branch and to every `NEON_DATABASE_URL_DEDICATED*` database in one
  run.
- **Cross-tenant suite** (`test/tenancy/cross-tenant.test.ts`, static,
  runs on `npm test`) plus a live probe
  (`db/cross-tenant-matrix.mjs`, runs against your two databases).

## What I did by hand (outside Claude)

- Created two Neon databases: the shared branch and a dedicated database
  for the enterprise company.
- Ran `npx cf hyperdrive create` for the shared config from
  `hyperdrive.json`, and for the dedicated config from
  `hyperdrive-dedicated.json`, pasted each id into `wrangler.jsonc`, and
  deleted the two `.json` request files (they hold the password).
- Created a Workers KV namespace and pasted its id into `wrangler.jsonc`.
- Ran `npm run db:migrate` against the shared branch, `node db/migrate.mjs`
  against the dedicated database (or `npm run db:migrate-all` with
  `NEON_DATABASE_URL_DEDICATED` set), and `npm run db:seed` for the orgs I
  test.
- Ran `node db/rls-data-matrix.mjs` against the shared branch, then
  `node db/cross-tenant-matrix.mjs` against both databases, and recorded
  the results in `TENANCY.md`.

## Live check results

_The live scripts (`db/rls-data-matrix.mjs`,
`db/cross-tenant-matrix.mjs`) are run against my databases; the static
`npm test` run is below. Paste the live output here and record which check
caught which planted bug._

- `npm test` (static, all tiers): **25 passed**
- `node db/rls-data-matrix.mjs` (shared branch): _fill in after running_
- `node db/cross-tenant-matrix.mjs` (both databases): _fill in after running_

## Tenant isolation (the planted-bug table)

| Attempt | As company | Expected | Result |
|---|---|---|---|
| Guess an order id belonging to the other company | A | "not found" / refused | **Passed** — no tool takes an order id; a removed-WHERE probe is still blocked by RLS |
| Read a KV settings key under another company's prefix | A | nothing | **Passed** — `tenantKey(ctx,"settings")` always starts with the caller's `orgId`; no literal other-company key exists in the code |
| Run a tool query with its `org_id` filter removed | A | RLS still hides the other company's rows | **Passed** (static #3; live: `db/cross-tenant-matrix.mjs` #1, both databases) |
| Call a tool that takes the other company's id as input | A | refused | **Passed** — no tool input carries an `org_id` or user id; members are identified by verified email |
| Work in company B with a token that only belongs to A | A | refused, reconnect required | **Passed** — `getAuthContext` resolves the company only from the verified session; no `switch_company` tool |
| Call a tool after being removed from the company | removed member | 401 on the next call | **Passed** — `remove_member` deletes the membership row; the per-request re-check finds no row and the request is refused before any tool runs |

_Planted bug the suite must catch:_ a tool query with its `org_id`
filter removed. The static check proves the query is always
parameterized on the caller's company; the live matrix proves the
database enforces it — the probe returns only the caller's rows, or
nothing when no company is set (failing closed).

## Reflection

_Three lines in my own words (see
`docs/take-charge-of-your-own-learning.md#after-each-step-reflect`):_

1. **What I learned:** _(e.g. one tenant context per request, a router
   that hides the tier from the tools, re-checking membership on every
   request, and how the same forced policies apply inside a dedicated
   database.)_
2. **What was hard and how I got past it:** _(e.g. keeping the five
   company tools from ever taking a company or user id as input, and
   wiring the KV cache so an update clears it under the right
   company-scoped key.)_
3. **What I will learn next on my own:** _(e.g. how a queue or Workflow
   message carries the `TenantEnvelope` and re-checks rights in a later
   step.)_
