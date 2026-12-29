# Step 06: Production Data Tools on Neon

## Live `/mcp` URL

_Not deployed yet. After `npm run deploy`: `https://learn-mcp-step-06.<your-account>.workers.dev/mcp`_

## What was built

- The Step 5 server, production-ready:
  * **Hyperdrive** pools connections to the `step-06` Neon branch (query caching OFF). Local dev uses the dev branch via `HYPERDRIVE_LOCAL_DEV_CONN_STRING` in `.dev.vars`.
  * **Least-privilege role** `step06_connector` (migration 003): no `BYPASSRLS`, no `TRUNCATE`, no schema changes, only read/write on the five business tables.
  * **Forced row-level security** on every business table with `USING` and `WITH CHECK` on `org_id = current_setting('app.tenant_id', true)`. The `true` means *missing_ok*: when no company is set for the transaction the setting is null, the comparison is never true, and the query sees NO rows — failing closed.
  * **Per-transaction company setting** via `forTenant` helper (`src/tenant.ts`): `set_config('app.tenant_id', $1, true)` as the first statement of every tool call's transaction, so a pooled connection can never carry one company's setting into another company's request (book lesson 19.9).
  * **List tool with pagination**: `list_orders` with filters (date range, customer, product) and cursor pagination; returns a page of ≤20 orders plus a `next_cursor` and a one-line summary.
  * **Summary tool**: `get_sales_summary` returns compact totals grouped by month, product or customer — fits the model's context.
  * **Transactional write tool**: `create_order` validates input, inserts the order header and all lines in ONE transaction at the products' CURRENT catalog prices (copy on purpose), and uses an idempotency key so retries return the original order instead of duplicating it.
  * **Data matrix** (static in `test/rls-data-matrix.test.ts`, live in `db/rls-data-matrix.mjs`): acts as one company against every table and tool, finds nothing of the other company's rows, plants two bugs (a `WITH CHECK (true)` policy and a query outside `forTenant`) and shows which check catches each.

## RLS policy walkthrough

**Migration 003:**
1. Creates the connector role `step06_connector` with `NOBYPASSRLS` — inside the migration, NOT the Neon console (a console-created role joins `neon_superuser` and gets `BYPASSRLS`, skipping every policy).
2. Grants `SELECT, INSERT, UPDATE, DELETE` on the five tables; explicitly NO `TRUNCATE` (RLS does not apply to `TRUNCATE`).
3. `ENABLE ROW LEVEL SECURITY` + `FORCE ROW LEVEL SECURITY` on every business table. `FORCE` makes the policies apply to the table's owner too — otherwise the owner would see every company's rows.
4. One policy per table, `FOR ALL TO PUBLIC`, with:
   * `USING (org_id = current_setting('app.tenant_id', true))` — reads, updates, deletes see only this company's rows.
   * `WITH CHECK (org_id = current_setting('app.tenant_id', true))` — writes for another company are refused.
   The `true` makes the setting return `null` when unset, so the comparison is never true: a query with no company set sees NO rows (failing closed, book lesson 19.9/19.10).

**The gaps from lesson 19.10 that this step closes:**
* No `SECURITY DEFINER` functions in the schema (a definer function runs as its owner and would skip the caller's policies).
* No plain views that the connector reads (a plain view runs with the owner's rights — only `security_invoker` views inherit the caller's RLS).
* Connector role has no `TRUNCATE` right (RLS does not apply to `TRUNCATE`).
* Hyperdrive query caching is OFF at config-creation time (`hyperdrive.json`): a cache keyed on query text does not know which company's transaction ran it, so it could hand one company's rows to another.
* Every "not found" error is identical whether the row is missing or belongs to another company — the tool queries do not branch on RLS visibility.

## ER diagram (unchanged from Step 5, with RLS overlay)

```mermaid
erDiagram
  customers ||--o{ orders : "places"
  orders ||--|{ order_items : "contains"
  products ||--o{ order_items : "sold as"
  categories ||--o{ products : "groups"

  customers {
    text org_id PK
    int customer_id PK
    text name
    text email
    text city "one city per customer (3NF)"
  }
  categories {
    text org_id PK
    int category_id PK
    text name
  }
  products {
    text org_id PK
    int product_id PK
    text name
    int category_id FK
    numeric price "current catalog price"
    int stock_qty
  }
  orders {
    text org_id PK
    int order_id PK
    int customer_id FK
    date order_date
    text idempotency_key "unique per company for retries"
  }
  order_items {
    text org_id PK
    int order_id PK
    int item_no PK
    int product_id FK
    numeric unit_price "copy kept on purpose"
    int quantity
  }
```

**RLS overlay (migration 003):** every table has a policy `*_tenant FOR ALL TO PUBLIC USING (org_id = current_setting('app.tenant_id', true)) WITH CHECK (org_id = current_setting('app.tenant_id', true))` and `FORCE ROW LEVEL SECURITY`.

## Data matrix — which check caught which bug

| Bug planted | What it was | Visible to the live matrix? | Caught by |
|-------------|-------------|----------------------------|-----------|
| 1. `CREATE POLICY orders_leak ON orders FOR INSERT TO PUBLIC WITH CHECK (true)` | An INSERT policy that accepts any row, regardless of `org_id`. | **YES** — the cross-company INSERT now succeeds, so the matrix's write test fails. | The live data matrix (`db/rls-data-matrix.mjs`) |
| 2. A tool query that runs OUTSIDE `forTenant` (no `app.tenant_id` set) | RLS is still on, so the query sees NO rows (failing closed). | **NO** — the cross-company read tests still PASS because both companies see zero rows. The matrix cannot distinguish "correct RLS hiding B's rows" from "no company set, so nothing is visible". | The **static check** (`test/rls-data-matrix.test.ts`): it greps `src/index.ts` for `forTenant(pool, orgId` and verifies every business query runs inside it. |
| 3. (Implicit) A query inside `forTenant` but missing the `org_id = $1` filter | RLS still hides the other company's rows. | **NO** — same reason as bug 2. | The **static check**: it verifies every query text in `src/index.ts` carries the tenant parameter (`org_id = $1`). |

## What to do next

1. Create a Neon branch named **`step-06`** (from your `step-05` branch).
2. Create a dev branch **`step-06-dev`** from it.
3. `npm install` — brings `cf`, `pg`, and the local runtime.
4. Create `.dev.vars` from `.dev.vars.example`:
   * `NEON_DATABASE_URL` = your dev branch's owner/pooled connection string (for `db/migrate.mjs`, `db/seed-demo.mjs`, `db/rls-data-matrix.mjs`).
   * `HYPERDRIVE_LOCAL_DEV_CONN_STRING` = your dev branch as the connector role `step06_connector` (for `npm run dev`).
5. `npm run db:migrate` — applies 001, 002, 003. Migration 003 creates the connector role `step06_connector` with `NOBYPASSRLS` and the forced RLS policies.
6. `npm run db:seed` — copies the demo sales into your company (`my-org` by default, or pass your org_id).
7. **Create the Hyperdrive config** (prompt 3):
   * Edit `hyperdrive.json`: replace `YOUR-PROD-HOST-pooled` with your **production branch**'s pooled host, `step06` database, and the connector role `step06_connector`. Leave `PASTE-PASSWORD-HERE` as is.
   * In your own terminal (so Claude never sees the password), run:
     ```bash
     npx cf hyperdrive create --body "$(cat hyperdrive.json)"
     # Windows PowerShell: npx cf hyperdrive create --body (Get-Content hyperdrive.json -Raw)
     ```
   * Give Claude only the **Hyperdrive ID** it prints, delete `hyperdrive.json`.
   * Put the ID in `wrangler.jsonc` → `hyperdrive[0].id`.
8. `npm test` — static checks pass (test/rls-data-matrix.test.ts).
9. `npm run db:rls-matrix` — live matrix pass (db/rls-data-matrix.mjs) with the two planted bugs shown and caught.
10. Deploy, test in Claude and ChatGPT, screenshots, tag `step-06-done`, push, submit.
