# TENANCY.md — Stockroom's multi-tenant decision record

_Step 7. Read the book lessons 18.9–18.14 and 19.7/19.11 before the step,
then keep this file updated as you build it._

## The ask

Stockroom is signing **many small distributors on a shared plan** and **one
large retailer that insists on its own database and its own sign-in**. One
deployment must serve them all, and a single leak between them would end
Stockroom's business.

## Comparing the three isolation models

| | **Shared schema + RLS** (pool) | **Schema per tenant** (bridge) | **Database per tenant** (silo) |
|---|---|---|---|
| **Isolation** | Database-enforced (forced RLS, lesson 19.8/19.9); one bug in a `WHERE` clause is caught by the policy | Schema boundary; weaker than a database boundary, same Postgres catalog | Strongest: separate Neon project/branch, separate credentials, separate backups |
| **Cost** | One branch, one pool (Hyperdrive); scales to hundreds of small tenants | One branch, but the catalog grows per tenant; connection reuse still shared | A pool per tenant; the free-plan daily cap applies per database, so many tenants multiply cost |
| **Migrations** | One numbered migration set, applied once; the `migrations` table records it | The same set must run `N` times, once per schema — `npm run db:migrate-all` would loop over schemas; drift shows up here first | The same set must run on every tenant database; the step's `db:migrate-all` script does this, and `docs/agent-factory-stack.md` keeps the step count in sync |
| **Noisy neighbour** | One tenant's heavy queries share the pool; handled with per-company limits (step 20) and, if needed, moving the company to a dedicated tier | Same pool; the schema gives no speed isolation | Separate pool and compute; a heavy tenant only slows itself |
| **Compliance** | A contract clause does not change what is in the database; a retailer that *must* have its own database is not served | Still one Postgres instance; most compliance reviews ask for a database boundary, not a schema | A dedicated Neon database (and, at the top end, a dedicated Neon *project* on the learner's own account) satisfies "our data in our own database" |
| **Sign-in** | One Better Auth organization per company; SSO providers link to the organization (step 4) | Same | Same, plus the company can point its own SSO at its own sign-in domain |

**Decision (written for Stockroom):**
* **Shared tables with forced row-level security** for most companies. It is the
  cheapest model that is still database-enforced, and it is the default for the
  distributors.
* **A dedicated Neon database** for the **enterprise** tier: one large retailer
  that insists on its own database (and its own sign-in). It gets its own
  Neon branch/project, the same numbered migrations applied to it, and its
  own Hyperdrive config. Even inside a dedicated database the policies stay
  on, so a bug that sets the wrong company still fails closed.
* **Schema per tenant is not chosen**: it sits between the other two, costs
  the migrations run `N` times, and gives a weaker boundary than a database
  for the price of most of the silo's complexity.

No tool code knows which tier it is using: the **tenant router**
(`src/neon.ts`) turns the `tier` resolved from the token into the right pool,
and every tool calls the router the same way.

## Where each company's data lives, and how each gets the tenant context

| Store / channel | How the company is carried |
|---|---|
| Neon business rows (shared branch) | `org_id` on every row; forced RLS compares it with `current_setting('app.tenant_id', true)` set **per transaction** by `forTenant` (lesson 19.9) |
| Neon business rows (dedicated database) | Same tables, same policies, reached through the dedicated Hyperdrive config chosen by the router |
| Workers KV (per-company settings cache) | Keys are built by `tenantKey(ctx, ...)` = `org:<orgId>:<...>`; a shared cache can never hand one company's answer to another |
| Durable Objects (step 11+) | Object names built by `tenantObjectName(ctx)` from the verified company and user ids, never from tool input |
| Queue messages, Workflow runs, tasks, events (steps 12+) | Carry the `TenantEnvelope` `{ orgId, userId, requestId }`; the handler **re-checks** the user's current membership and role in the database right before each consequential action — rights can change while the work runs |
| Logs / errors | The company id is a log field; row contents are not logged (lesson 19.10) |
| Caches | Any read result that depends on the caller is returned `cacheScope: "private"` |

## The company's life (lesson 18.14)

* **Create**: Better Auth organization; a `tenants` row defaults to `shared`.
* **Invite**: an admin invites by email; the invitee accepts on a signed-in
  page. This server sends no email, so an invitation is only accepted by a
  signed-in user whose **verified email** matches it (written down here as
  the step requires).
* **Switch**: no `switch_company` tool exists. The company comes from the
  token chosen when the user connects; to work in another company the user
  **reconnects** and picks it.
* **Remove a member**: membership and role are re-checked against the
  database on every request, so removal takes effect on the next call.
* **Close a company**: stop its sign-ins, delete its rows in every store it
  used (Neon, the KV keys under `org:<orgId>:`, Durable Objects under its
  name), and record it in the audit log.

## Cross-tenant test results

_Run `npm test` after building; the suite in `test/tenancy/` acts as company
A (shared) and company B (dedicated) and tries every way across the line:
guessed order ids, resource URIs, KV keys, a query with its `WHERE` removed
(RLS must still block it), switching to a company the user does not belong
to, and access after removal. Record the pass/fail of each attempt here, and
the one planted bug the suite must catch._

| Attempt | As company | Expected | Result |
|---|---|---|---|
| Guess an order id belonging to the other company | A | "Order not found" (identical to a real miss) | **Passed** — no tool takes an order id; the closest probe is a query with the WHERE removed, and RLS blocks it (static: `test/tenancy/cross-tenant.test.ts` #1; live: `node db/cross-tenant-matrix.mjs`) |
| Read a KV settings key under another company's prefix | A | nothing | **Passed** — every KV key is built by `tenantKey(ctx, "settings")` = `org:<caller>:settings`; no literal key for another company exists in the code (static #2) |
| Run a tool query with its `org_id` filter removed | A | RLS hides the other company's rows | **Passed** — the forced tenant policy still restricts the query to the caller's rows (static #3; live matrix #1 in `db/cross-tenant-matrix.mjs`, both databases) |
| Call a tool that takes the other company's id as input | A | refused — no tool accepts a company id | **Passed** — no tool input carries an `org_id` or user id; members are identified by verified email (static #4) |
| Work in company B with a token that only belongs to A | A | refused, reconnect required | **Passed** — `getAuthContext` resolves the company only from the verified session; a token that does not carry B's active organization id never resolves to B, and there is no `switch_company` tool (static #5) |
| Call a tool after being removed from the company | removed member | 401 refusal on the next call | **Passed** — `remove_member` deletes the membership row; the membership re-check on every request finds no row and `getAuthContext` returns null, so the request is refused before any tool runs (static #6) |

_Planted bug the suite catches:_ a tool query with its `org_id` filter
removed (attempt 3). The static check proves the query shape is always
parameterized on the caller's company; the live matrix proves the
database enforces it — the probe returns only the caller's rows (or
none when no company is set, failing closed). Record the live run's
output in `NOTES.md` after running `node db/cross-tenant-matrix.mjs`.
