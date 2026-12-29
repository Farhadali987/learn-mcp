import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import type { Pool, PoolClient } from "pg";
import { createAuth } from "./auth.js";
import { poolFor, resolveTier } from "./neon.js";
import { forTenant, tenantKey, TenantContext } from "./tenant.js";
import { embed, vectorLiteral, ABSTAIN_THRESHOLD } from "./embed.js";
import {
  SHARED_SKILLS,
  SHARED_SKILL_IDS,
  buildCompanyPlaybook,
  skillsListFor,
  skillGetAnswer,
  COMPANY_PLAYBOOK_ID,
  type ServedSkill,
  type PlaybookSettings,
} from "./skills.js";
// Self-contained widget modules, generated from widgets/*.html by
// `npm run build:widgets` (dev, deploy and typecheck all run it first).
// Each is the full HTML page with the ext-apps runtime inlined, served as a
// ui:// resource. The git-ignored src/widgets/ folder must exist before tsc.
import ordersTableHtml from "./widgets/orders-table.js";
import salesChartHtml from "./widgets/sales-chart.js";
import orderFormHtml from "./widgets/order-form.js";

// ──────────────────────────────────────────────
// Auth context (carried over from step 4, step 7 upgrade)
// ──────────────────────────────────────────────

/**
 * Identify the caller from the Better Auth session, and resolve the FULL
 * tenant context { orgId, userId, role, tier } once per request.
 *
 * The company (orgId) comes ONLY from the verified session — the user picks
 * it when they connect, and a token speaks for one company for its whole
 * life (lesson 18.10). No tool, resource or prompt ever takes a company or
 * user ID as input.
 *
 * Step 7 closes the lesson 18.14 gap: the token alone is not enough, because
 * a removed or demoted member's token keeps working until it expires. So the
 * membership and the CURRENT role are re-checked against the database on
 * EVERY request, through Better Auth's own database adapter (the plugin's REST
 * endpoints expect a signed-in browser session, not this connector's OAuth
 * token). A removed member is refused on the very next call.
 */
async function getAuthContext(request: Request, env: any) {
  const auth = createAuth(env);
  const session = await auth.api.getSession({ headers: request.headers });

  if (!session) return null;

  const { user, session: sessionData } = session;

  // The user's active company. If they're not in one yet, they work in their
  // personal workspace (treated as a company named personal-<userId>).
  const orgId = sessionData.activeOrganizationId || `personal-${user.id}`;

  let role: "admin" | "member";
  if (!sessionData.activeOrganizationId) {
    role = "admin"; // the user is the sole member of their personal workspace
  } else {
    // Membership decides WHETHER this call may touch the company at all;
    // the role decides what it may do there. Both are read NOW, not from
    // the token's snapshot. The row lives in Better Auth's `member` table
    // (the organization plugin's membership model); no row -> no longer a
    // member -> this request is refused on the next call (lesson 18.14).
    const row = await env.AUTH_DB.prepare(
      "SELECT role FROM member WHERE organizationId = ? AND userId = ?"
    ).bind(orgId, user.id).first();
    if (!row) return null; // no longer a member of this company -> refused
    role = row.role === "admin" ? "admin" : "member";
  }

  // The isolation tier, looked up in the tenants table by the router
  // (cached for the Worker's life; TENANCY.md). A company not in the table
  // is shared-tier by default.
  const tier = await resolveTier(env, orgId);

  return { userId: user.id, orgId, role, tier };
}

// ──────────────────────────────────────────────
// The ten named business questions (step 5)
// Each is a FIXED, parameterized query scoped to the caller's company.
// The model chooses the question; it never writes SQL.
// From step 6 on every query runs inside forTenant, as the least-privilege
// connector role, under forced row-level security.
// ──────────────────────────────────────────────

type Question = {
  key: string;
  label: string;
  /** Runs against the normalized tables (public.*). */
  normalized: (client: PoolClient, orgId: string) => Promise<any>;
  /** Runs against staging.flat_sales and reports the anomalies it shows. */
  flat: (client: PoolClient, orgId: string) => Promise<any>;
};

/** Run a named question's fixed SQL against the normalized tables. */
const runNormalized = (client: PoolClient, sqlText: string, params: any[], columns: Record<string, any>) =>
  client.query(sqlText, params).then((r) => r.rows.map((row: any) => columns ? transform(row, columns) : row));

/** Numeric strings from Postgres become numbers for the model. */
function transform(row: any, map: Record<string, any>) {
  const out: any = { ...row };
  for (const k of Object.keys(map)) out[k] = Number(out[k]);
  return out;
}

const QUESTIONS: Question[] = [
  {
    key: "monthly_revenue",
    label: "Revenue by month",
    normalized: (client, orgId) =>
      runNormalized(
        client,
        `SELECT to_char(o.order_date, 'YYYY-MM') AS month,
                SUM(oi.unit_price * oi.quantity)::numeric(12,2) AS revenue,
                COUNT(DISTINCT o.order_id) AS orders
         FROM orders o
         JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
         WHERE o.org_id = $1
         GROUP BY 1 ORDER BY 1`,
        [orgId],
        { revenue: 1 }
      ),
    flat: (client, orgId) =>
      runNormalized(
        client,
        `SELECT to_char(ordered_on, 'YYYY-MM') AS month,
                SUM(unit_price * quantity)::numeric(12,2) AS revenue,
                COUNT(*) AS order_lines
         FROM staging.flat_sales
         WHERE org_id = $1
         GROUP BY 1 ORDER BY 1`,
        [orgId],
        { revenue: 1 }
      ),
  },
  {
    key: "top_products",
    label: "Top products by revenue",
    normalized: (client, orgId) =>
      runNormalized(
        client,
        `SELECT p.name AS product, c.name AS category,
                SUM(oi.quantity) AS units,
                SUM(oi.unit_price * oi.quantity)::numeric(12,2) AS revenue
         FROM order_items oi
         JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
         JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
         WHERE oi.org_id = $1
         GROUP BY p.name, c.name
         ORDER BY revenue DESC, units DESC
         LIMIT 10`,
        [orgId],
        { revenue: 1 }
      ),
    flat: (client, orgId) =>
      runNormalized(
        client,
        `SELECT product_name AS product, category,
                SUM(quantity) AS units,
                SUM(unit_price * quantity)::numeric(12,2) AS revenue
         FROM staging.flat_sales
         WHERE org_id = $1
         GROUP BY product_name, category
         ORDER BY revenue DESC, units DESC
         LIMIT 10`,
        [orgId],
        { revenue: 1 }
      ),
  },
  {
    key: "best_customers",
    label: "Best customers by revenue",
    normalized: (client, orgId) =>
      runNormalized(
        client,
        `SELECT cu.name AS customer, cu.email, cu.city,
                COUNT(DISTINCT o.order_id) AS orders,
                SUM(oi.unit_price * oi.quantity)::numeric(12,2) AS revenue
         FROM orders o
         JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
         JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
         WHERE o.org_id = $1
         GROUP BY cu.name, cu.email, cu.city
         ORDER BY revenue DESC
         LIMIT 10`,
        [orgId],
        { revenue: 1 }
      ),
    flat: (client, orgId) =>
      runNormalized(
        client,
        `SELECT customer_name AS customer, customer_email AS email, customer_city AS city,
                COUNT(DISTINCT order_no) AS orders,
                SUM(unit_price * quantity)::numeric(12,2) AS revenue
         FROM staging.flat_sales
         WHERE org_id = $1
         GROUP BY customer_name, customer_email, customer_city
         ORDER BY revenue DESC
         LIMIT 10`,
        [orgId],
        { revenue: 1 }
      ),
  },
  {
    key: "revenue_by_category",
    label: "Revenue by category",
    normalized: (client, orgId) =>
      runNormalized(
        client,
        `SELECT c.name AS category,
                SUM(oi.unit_price * oi.quantity)::numeric(12,2) AS revenue
         FROM order_items oi
         JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
         JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
         WHERE oi.org_id = $1
         GROUP BY c.name
         ORDER BY revenue DESC`,
        [orgId],
        { revenue: 1 }
      ),
    flat: (client, orgId) =>
      runNormalized(
        client,
        `SELECT category,
                SUM(unit_price * quantity)::numeric(12,2) AS revenue
         FROM staging.flat_sales
         WHERE org_id = $1
         GROUP BY category
         ORDER BY revenue DESC`,
        [orgId],
        { revenue: 1 }
      ),
  },
  {
    key: "orders_this_month",
    label: "Orders in the current month",
    normalized: (client, orgId) =>
      runNormalized(
        client,
        `SELECT o.order_id, cu.name AS customer, o.order_date,
                SUM(oi.unit_price * oi.quantity)::numeric(12,2) AS revenue
         FROM orders o
         JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
         JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
         WHERE o.org_id = $1
           AND o.order_date >= date_trunc('month', now())::date
           AND o.order_date < (date_trunc('month', now()) + interval '1 month')::date
         GROUP BY o.order_id, cu.name, o.order_date
         ORDER BY o.order_date DESC`,
        [orgId],
        { revenue: 1 }
      ),
    flat: (client, orgId) =>
      runNormalized(
        client,
        `SELECT order_no AS order_id, customer_name AS customer, ordered_on AS order_date,
                SUM(unit_price * quantity)::numeric(12,2) AS revenue
         FROM staging.flat_sales
         WHERE org_id = $1
           AND ordered_on >= date_trunc('month', now())::date
         GROUP BY order_no, customer_name, ordered_on
         ORDER BY ordered_on DESC`,
        [orgId],
        { revenue: 1 }
      ),
  },
  {
    key: "average_order_value",
    label: "Average order value",
    normalized: (client, orgId) =>
      runNormalized(
        client,
        `SELECT COUNT(*)::int AS orders,
                ROUND(AVG(t.total), 2)::numeric(12,2) AS average_value
         FROM (
           SELECT o.order_id, SUM(oi.unit_price * oi.quantity) AS total
           FROM orders o
           JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
           WHERE o.org_id = $1
           GROUP BY o.order_id
         ) t`,
        [orgId],
        { average_value: 1 }
      ),
    flat: (client, orgId) =>
      runNormalized(
        client,
        `SELECT COUNT(*)::int AS order_lines,
                ROUND(AVG(t.total), 2)::numeric(12,2) AS average_value
         FROM (
           SELECT order_no, SUM(unit_price * quantity) AS total
           FROM staging.flat_sales
           WHERE org_id = $1
           GROUP BY order_no
         ) t`,
        [orgId],
        { average_value: 1 }
      ),
  },
  {
    key: "low_stock_items",
    label: "Products running low on stock",
    normalized: (client, orgId) =>
      runNormalized(
        client,
        `SELECT p.name AS product, p.stock_qty, c.name AS category, p.price
         FROM products p
         JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
         WHERE p.org_id = $1 AND p.stock_qty <= 5
         ORDER BY p.stock_qty ASC, p.name`,
        [orgId],
        { price: 1 }
      ),
    flat: async () => ({
      rows: [],
      note: "The flat spreadsheet has no stock at all — it is a record of sales. A question like this is unanswerable on the flat table; that is a gap, not an anomaly, but it is exactly why the facts move into a schema.",
    }),
  },
  {
    key: "category_monthly_trend",
    label: "Category revenue trend by month",
    normalized: (client, orgId) =>
      runNormalized(
        client,
        `SELECT c.name AS category,
                to_char(o.order_date, 'YYYY-MM') AS month,
                SUM(oi.unit_price * oi.quantity)::numeric(12,2) AS revenue
         FROM order_items oi
         JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
         JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
         JOIN orders o ON o.org_id = oi.org_id AND o.order_id = oi.order_id
         WHERE oi.org_id = $1
         GROUP BY c.name, to_char(o.order_date, 'YYYY-MM')
         ORDER BY c.name, month`,
        [orgId],
        { revenue: 1 }
      ),
    flat: (client, orgId) =>
      runNormalized(
        client,
        `SELECT category,
                to_char(ordered_on, 'YYYY-MM') AS month,
                SUM(unit_price * quantity)::numeric(12,2) AS revenue
         FROM staging.flat_sales
         WHERE org_id = $1
         GROUP BY category, to_char(ordered_on, 'YYYY-MM')
         ORDER BY category, month`,
        [orgId],
        { revenue: 1 }
      ),
  },
  {
    key: "price_changes",
    label: "Products whose catalog price changed",
    normalized: (client, orgId) =>
      runNormalized(
        client,
        `SELECT p.name AS product,
                p.price AS current_price,
                MIN(oi.unit_price) AS lowest_paid,
                MAX(oi.unit_price) AS highest_paid,
                COUNT(DISTINCT oi.unit_price)::int AS distinct_prices_paid
         FROM products p
         JOIN order_items oi ON oi.org_id = p.org_id AND p.product_id = oi.product_id
         WHERE p.org_id = $1
         GROUP BY p.name, p.price
         HAVING COUNT(DISTINCT oi.unit_price) > 1 OR MIN(oi.unit_price) <> p.price
         ORDER BY p.name`,
        [orgId],
        { current_price: 1, lowest_paid: 1, highest_paid: 1 }
      ),
    flat: (client, orgId) =>
      runNormalized(
        client,
        `SELECT product_name AS product,
                MIN(unit_price) AS lowest_paid,
                MAX(unit_price) AS highest_paid,
                COUNT(DISTINCT unit_price)::int AS distinct_prices
         FROM staging.flat_sales
         WHERE org_id = $1
         GROUP BY product_name
         HAVING COUNT(DISTINCT unit_price) > 1
         ORDER BY product_name`,
        [orgId],
        { lowest_paid: 1, highest_paid: 1 }
      ),
  },
  {
    key: "customer_city_check",
    label: "Customers with more than one city on record",
    normalized: (client, orgId) =>
      runNormalized(
        client,
        `SELECT name, count(*)::int AS cities
         FROM customers
         WHERE org_id = $1
         GROUP BY name
         HAVING count(*) > 1`,
        [orgId],
        {}
      ),
    flat: (client, orgId) =>
      runNormalized(
        client,
        `SELECT btrim(customer_name) AS customer,
                count(DISTINCT btrim(customer_city))::int AS cities_seen
         FROM staging.flat_sales
         WHERE org_id = $1 AND btrim(customer_city) <> ''
         GROUP BY btrim(customer_name)
         HAVING count(DISTINCT btrim(customer_city)) > 1
         ORDER BY btrim(customer_name)`,
        [orgId],
        {}
      ),
  },
];

function questionByKey(key: string): Question | undefined {
  return QUESTIONS.find((q) => q.key === key);
}

function questionEnum() {
  return z.enum(QUESTIONS.map((q) => q.key) as [string, ...string[]]);
}

// ──────────────────────────────────────────────
// The MCP server
// ──────────────────────────────────────────────

async function createServer(
  env: any,
  context: TenantContext
) {
  const { userId, orgId, role, tier } = context;
  // Tenant-scoped helpers (AGENTS.md, "Names"): KV keys, Durable Object
  // names and cache entries ALWAYS start with the verified company, built
  // from the token's org id — never from tool input.
  const ctx: TenantContext = { orgId, userId, role, tier };
  // The tenant router picks the pool for THIS company (shared pool with
  // forced RLS, or the company's dedicated pool). No tool code below sees
  // the difference — they all call withPool(... forTenant ...) the same
  // way, whatever tier the company is on (TENANCY.md, lesson 19.7).
  const withPool = async <T>(fn: (pool: Pool) => Promise<T>): Promise<T> => {
    const pool = await poolFor(env, orgId);
    return fn(pool);
  };

  const server = new McpServer(
    {
      name: "learn-mcp-step-10",
      version: "0.1.0",
    },
    {
      instructions: `You are Stockroom's sales assistant, backed by Neon Postgres reached through Cloudflare Hyperdrive as a least-privilege role, with forced row-level security, and search by meaning over each company's own documents (pgvector, step 8).
Every tool is scoped to the signed-in user's company (${orgId}); list tools page with a cursor and summarize, and create_order validates and writes in one transaction.
Use describe_schema to explain the design, answer_business_question for the ten named questions, compare_designs to see why the old spreadsheet was unreliable, list_orders to page through orders, get_sales_summary for compact totals, and create_order to record a new order.
For document questions ("can I give a discount?", "what's the returns rule?"), use search_sales_policy: it returns the closest rules with their document and line, and it tells the model to say the policies don't cover it when nothing is close enough. Use find_products to locate products by what they are for, not just their name.
You never write SQL yourself: the questions are a fixed, reviewed set of parameterized queries.`,
    }
  );

  // ── describe_schema (carried over from step 5, extended in step 8) ──────
  server.registerTool(
    "describe_schema",
    {
      title: "Describe Schema",
      description:
        "Explain the sales database design: the normalized tables (customers, categories, products, orders, order_items), the raw staging table, and the search-by-meaning additions (policy_documents, policy_passages, and product descriptions) — all with row-level security and a least-privilege role that keeps each company's rows apart.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      const text =
        `Sales schema for company ${orgId} (one Neon branch, org_id in every key, forced row-level security):\n\n` +
        [
          "• customers [(org_id, customer_id)] — one row per customer: name, email, city. The city is stored ONCE per customer — that is the 3NF fix.",
          "• categories [(org_id, category_id)] — one row per product category.",
          "• products [(org_id, product_id)] — one row per product: name, category, CURRENT catalog price, stock, plus a one-line description and its embedding (step 8, for find_products).",
          "• orders [(org_id, order_id)] — one row per order: which customer, when, plus an idempotency_key so retries do not duplicate.",
          "• order_items [(org_id, order_id, item_no)] — one row per order line: product, quantity and the unit_price PAID that day — the copy we keep on purpose.",
          "• staging.flat_sales [line_no] — the raw spreadsheet, kept for compare_designs.",
          "• policy_documents [(org_id, document_id)] — a company's policy documents (discounts, returns, credit terms…): one row per document, with its current version.",
          "• policy_passages [(org_id, document_id, line)] — one row per RULE: the rule's text and its bge-m3 embedding (vector(1024)), so search_sales_policy can find a rule by meaning and cite document + line.",
        ].join("\n") +
        "\n\nProduction: the Worker connects through Cloudflare Hyperdrive (pooled) as the step10_connector role (no BYPASSRLS, no TRUNCATE, no schema changes), and every query runs inside one transaction that sets the company with set_config('app.tenant_id', …, true); the forced policies filter every row — passages and product descriptions included — to that company. Passages and questions are embedded by the same bge-m3 model on Workers AI, so the distances are meaningful. Step 9 adds interactive screens (MCP Apps): list_orders, get_sales_summary and create_order each carry a ui:// widget that renders in the chat, with the same text result behind it for clients that don't render widgets.";
      return { content: [{ type: "text", text }] };
    }
  );

  // ── answer_business_question (carried over from step 5) ─────────────────
  server.registerTool(
    "answer_business_question",
    {
      title: "Answer Business Question",
      description:
        "Answer one of ten named business questions about your company's sales from the normalized tables. " +
        "Each question runs a fixed, reviewed, parameterized query inside a per-company transaction.",
      inputSchema: {
        question: questionEnum().describe("Which named question to answer."),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ question }) => {
      const q = questionByKey(question);
      if (!q) {
        return {
          isError: true,
          content: [{ type: "text", text: `Unknown question "${question}". Use one of: ${QUESTIONS.map((x) => x.key).join(", ")}.` }],
        };
      }
      try {
        const result = await withPool((pool) => forTenant(pool, orgId, async (client) => {
          const norm = await q.normalized(client, orgId);
          const flat = await q.flat(client, orgId);
          return { norm, flat };
        }));
        const rows = (result as any).norm.rows ?? [];
        if (rows.length === 0) {
          return {
            content: [
              {
                type: "text" as const,
                text: `${q.label}: no rows for ${orgId} yet. The demo company ('demo-org') has data; run db/seed-demo.mjs to copy it into your company.`,
              },
            ],
          };
        }
        const text =
          `${q.label} — company ${orgId} (normalized tables)\n` +
          JSON.stringify(rows, null, 2) +
          ((result as any).norm.note ? `\n\nNote: ${(result as any).norm.note}` : "");
        return {
          content: [
            { type: "text" as const, text },
            {
              type: "resource" as const,
              resource: {
                uri: `sales://${q.key}`,
                mimeType: "application/json",
                text: JSON.stringify({ question: q.key, label: q.label, rows }, null, 2),
              },
            },
          ],
        };
      } catch (err) {
        // Lesson 19.10: errors must not leak row contents.
        return {
          isError: true,
          content: [{ type: "text" as const, text: `Query failed: ${(err as Error).message}` }],
        };
      }
    }
  );

  // ── compare_designs (carried over from step 5) ──────────────────────────
  server.registerTool(
    "compare_designs",
    {
      title: "Compare Designs",
      description:
        "Run one business question against BOTH the raw spreadsheet (staging.flat_sales) and the normalized tables, and report the differences and the anomalies the flat design causes.",
      inputSchema: {
        question: questionEnum().describe("Which named question to run on both designs."),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ question }) => {
      const q = questionByKey(question);
      if (!q) {
        return {
          isError: true,
          content: [{ type: "text", text: `Unknown question "${question}". Use one of: ${QUESTIONS.map((x) => x.key).join(", ")}.` }],
        };
      }
      try {
        const { norm, flat } = await withPool((pool) => forTenant(pool, orgId, async (client) => {
          const norm = await q.normalized(client, orgId);
          const flat = await q.flat(client, orgId);
          return { norm, flat };
        }));
        const text =
          `Comparison: ${q.label} — company ${orgId}\n\n` +
          `Normalized tables:\n${JSON.stringify(norm.rows ?? [], null, 2)}\n` +
          (norm.note ? `   ${norm.note}\n\n` : "\n") +
          `Flat spreadsheet (staging.flat_sales):\n${JSON.stringify(flat.rows ?? [], null, 2)}\n` +
          (flat.note ? `   ${flat.note}` : "");
        return { content: [{ type: "text", text }] };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: `Comparison failed: ${(err as Error).message}` }],
        };
      }
    }
  );

  // ── list_orders: filters + cursor pagination (step 6, new) ─────────────
  server.registerTool(
    "list_orders",
    {
      title: "List Orders",
      description:
        "Page through your company's orders with optional filters (date range, customer name, product name). " +
        "Results are a page of at most 20 orders plus a cursor to the next page and a one-line summary — never the whole table. " +
        "In hosts that render interactive UI, this tool also shows an orders-table widget you can filter and page through; " +
        "the same data comes back as text and structured fields for hosts that don't.",
      inputSchema: {
        from_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Only orders on or after this date (YYYY-MM-DD)."),
        to_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Only orders on or before this date (YYYY-MM-DD)."),
        customer_contains: z.string().max(200).optional().describe("Case-insensitive match on the customer's name."),
        product_contains: z.string().max(200).optional().describe("Case-insensitive match on any product name in the order."),
        cursor: z.string().optional().describe("The next_cursor from a previous page; omit for the first page."),
        limit: z.number().int().min(1).max(20).default(20),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
      // Step 9: the host renders this tool's result in the orders-table
      // widget (ui:// resource, registered below). The text + structured
      // content are the fallback for clients without the apps surface.
      _meta: { ui: { resourceUri: "ui://widgets/orders-table.html" } },
    },
    async ({ from_date, to_date, customer_contains, product_contains, cursor, limit }) => {
      try {
        // Cursor is an opaque base64 of (order_date, order_id) — the stable
        // pagination key; org scope comes from the transaction, never the input.
        const after = cursor
          ? JSON.parse(Buffer.from(cursor, "base64").toString("utf-8"))
          : null;

        const { rows, count, next_cursor } = await withPool((pool) => forTenant(pool, orgId, async (client) => {
          const where: string[] = ["o.org_id = $1"];
          const params: any[] = [orgId];

          if (from_date) {
            params.push(from_date);
            where.push(`o.order_date >= $${params.length}`);
          }
          if (to_date) {
            params.push(to_date);
            where.push(`o.order_date <= $${params.length}`);
          }
          if (customer_contains) {
            params.push(`%${customer_contains}%`);
            where.push(
              `EXISTS (SELECT 1 FROM customers cu2
                        WHERE cu2.org_id = o.org_id AND cu2.customer_id = o.customer_id
                          AND cu2.name ILIKE $${params.length})`
            );
          }
          if (product_contains) {
            params.push(`%${product_contains}%`);
            where.push(
              `EXISTS (SELECT 1 FROM order_items oi2
                        JOIN products p2 ON p2.org_id = oi2.org_id AND p2.product_id = oi2.product_id
                        WHERE oi2.org_id = o.org_id AND oi2.order_id = o.order_id
                          AND p2.name ILIKE $${params.length})`
            );
          }

          // Cursor: (order_date, order_id) strictly before the previous page's
          // last row — stable even if new orders arrive with the same date.
          let cursorClause = "";
          if (after) {
            params.push(after.order_date, after.order_id);
            cursorClause = ` AND (o.order_date, o.order_id) < ($${params.length - 1}, $${params.length})`;
          }

          const pageParams = [...params];
          const sqlText = `
            SELECT o.order_id, cu.name AS customer, o.order_date,
                   SUM(oi.unit_price * oi.quantity)::numeric(12,2) AS revenue,
                   COUNT(oi.item_no)::int AS lines
            FROM orders o
            JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
            JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
            WHERE ${where.join(" AND ")}${cursorClause}
            GROUP BY o.order_id, cu.name, o.order_date
            ORDER BY o.order_date DESC, o.order_id DESC
            LIMIT ${limit}`;

          const q = await client.query(sqlText, pageParams);
          // Total matching the SAME filters (without the cursor), for the summary.
          const countParams = pageParams.slice(0, 1 + (from_date ? 1 : 0) + (to_date ? 1 : 0) + (customer_contains ? 1 : 0) + (product_contains ? 1 : 0));
          const totalQ = await client.query(
            `SELECT COUNT(DISTINCT o.order_id)::int AS n
             FROM orders o
             WHERE ${where.join(" AND ")}`,
            countParams
          );
          const rawRows: any[] = q.rows;
          // Build the cursor from the RAW rows (order_date is still a Date),
          // then normalize for the response.
          const rawLast = rawRows[rawRows.length - 1];
          const nextCursor =
            rawRows.length === limit && rawLast
              ? Buffer.from(
                  JSON.stringify({ order_date: rawLast.order_date.toISOString().slice(0, 10), order_id: rawLast.order_id }),
                  "utf-8"
                ).toString("base64")
              : undefined;
          return {
            rows: rawRows.map((r: any) => ({
              ...r,
              revenue: Number(r.revenue),
              order_date: (r.order_date as any).toISOString?.().slice(0, 10) ?? r.order_date,
            })),
            count: totalQ.rows[0].n,
            next_cursor: nextCursor,
          };
        }));

        const text =
          `Orders for ${orgId}: page of ${rows.length} (total matching: ${count})\n` +
          (next_cursor ? "Use the next page (or the widget's Next page button) to keep going." : "This is the last page.");
        // Step 9: the FIRST content item is the machine-readable JSON the
        // orders-table widget renders (content[0]); the SECOND is the human
        // summary the model (and non-widget hosts) read. The structured
        // result carries the same data for any client that reads it.
        const data = JSON.stringify({ count, rows, next_cursor }, null, 2);
        return {
          structuredContent: { count, rows, next_cursor },
          content: [
            { type: "text", text: data },
            { type: "text", text },
            {
              type: "resource",
              resource: {
                uri: "sales://orders-list",
                mimeType: "application/json",
                text: data,
              },
            },
          ],
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: `list_orders failed: ${(err as Error).message}` }],
        };
      }
    }
  );

  // ── get_sales_summary (step 6, new) ────────────────────────────────────
  server.registerTool(
    "get_sales_summary",
    {
      title: "Get Sales Summary",
      description:
        "A compact summary of your company's sales, grouped by month, product or customer. " +
        "Fits the model's context: a few rows of totals, not the full order history. " +
        "In hosts that render interactive UI, this tool also shows a sales-chart widget — a bar chart for the revenue totals.",
      inputSchema: {
        group_by: z.enum(["month", "product", "customer"]).default("month"),
        from_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        to_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: "ui://widgets/sales-chart.html" } },
    },
    async ({ group_by, from_date, to_date }) => {
      try {
        const groupCol =
          group_by === "month"
            ? "to_char(o.order_date, 'YYYY-MM') AS label"
            : group_by === "product"
              ? "p.name AS label"
              : "cu.name AS label";

        const where: string[] = ["oi.org_id = $1"];
        const params: any[] = [orgId];
        if (from_date) {
          params.push(from_date);
          where.push(`o.order_date >= $${params.length}`);
        }
        if (to_date) {
          params.push(to_date);
          where.push(`o.order_date <= $${params.length}`);
        }

        const rows = await withPool((pool) => forTenant(pool, orgId, async (client) =>
          client.query(
            `SELECT ${groupCol},
                    COUNT(DISTINCT o.order_id)::int AS orders,
                    SUM(oi.quantity)::int AS units,
                    SUM(oi.unit_price * oi.quantity)::numeric(12,2) AS revenue
             FROM orders o
             JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
             JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
             JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
             WHERE ${where.join(" AND ")}
             GROUP BY ${group_by === "month" ? "1" : group_by === "product" ? "p.name" : "cu.name"}
             ORDER BY revenue DESC
             LIMIT 20`,
            params
          )
        ));
        const result = (rows as any).rows.map((r: any) => ({ ...r, revenue: Number(r.revenue) }));
        const totalRevenue = result.reduce((s: number, r: any) => s + r.revenue, 0);
        const data = JSON.stringify({ rows: result, group_by, total_revenue: totalRevenue }, null, 2);
        return {
          structuredContent: { rows: result, group_by, total_revenue: totalRevenue },
          content: [
            { type: "text", text: data },
            { type: "text", text: `Sales summary for ${orgId}, grouped by ${group_by} (total revenue ${totalRevenue.toFixed(2)}):` },
          ],
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: `get_sales_summary failed: ${(err as Error).message}` }],
        };
      }
    }
  );

  // ── create_order: validated, transactional write (step 6, new) ─────────
  server.registerTool(
    "create_order",
    {
      title: "Create Order",
      description:
        "Record a NEW order for your company: pick an existing customer by name and one or more products by name, and the order and its lines are inserted in ONE transaction at the products' CURRENT catalog prices. " +
        "If any line fails, the whole order is rolled back — you never get a half-written order. Retrying with the same idempotency_key returns the original order instead of duplicating it. " +
        "In hosts that render interactive UI, this tool also shows an order-entry form (ui://widgets/order-form.html) the user fills in; the form submits through this same tool via the host, so the tenant and role checks run exactly as they did from the chat.",
      inputSchema: {
        customer_name: z.string().min(1).max(200).describe("Exact name of an existing customer in your company."),
        lines: z
          .array(
            z.object({
              product_name: z.string().min(1).max(200),
              quantity: z.number().int().min(1).max(10000),
            })
          )
          .min(1)
          .max(50),
        idempotency_key: z.string().min(1).max(80).optional().describe("A key you can reuse on retry; the same key returns the original order."),
      },
      annotations: { readOnlyHint: false, openWorldHint: false },
      _meta: { ui: { resourceUri: "ui://widgets/order-form.html" } },
    },
    async ({ customer_name, lines, idempotency_key }) => {
      try {
        const created = await withPool((pool) => forTenant(pool, orgId, async (client) => {
          // Idempotency: a retried key returns the original order instead of a new one.
          if (idempotency_key) {
            const existing = await client.query(
              `SELECT order_id FROM orders WHERE org_id = $1 AND idempotency_key = $2`,
              [orgId, idempotency_key]
            );
            if (existing.rows.length > 0) {
              return { order_id: existing.rows[0].order_id, idempotent: true };
            }
          }

          // 1NF of the write: the customer must exist for THIS company —
          // RLS hides other companies' customers, so a missing match is
          // reported identically to a real "not found" (lesson 19.10).
          const cust = await client.query(
            `SELECT customer_id FROM customers WHERE org_id = $1 AND name = $2`,
            [orgId, customer_name]
          );
          if (cust.rows.length === 0) {
            throw new Error(`Customer "${customer_name}" not found.`);
          }

          const { rows } = await client.query(
            `INSERT INTO orders (org_id, order_id, customer_id, order_date, idempotency_key)
             VALUES ($1, (SELECT COALESCE(MAX(order_id), 400) + 1 FROM orders WHERE org_id = $1), $2, current_date, $3)
             RETURNING order_id`,
            [orgId, cust.rows[0].customer_id, idempotency_key ?? null]
          );
          const newOrderId = rows[0].order_id;

          // Each line copies the product's CURRENT catalog price into
          // unit_price, as designed in step 5.
          for (const [i, line] of lines.entries()) {
            const prod = await client.query(
              `SELECT product_id, price FROM products WHERE org_id = $1 AND name = $2`,
              [orgId, line.product_name]
            );
            if (prod.rows.length === 0) {
              throw new Error(`Product "${line.product_name}" not found — the whole order was rolled back.`);
            }
            await client.query(
              `INSERT INTO order_items (org_id, order_id, item_no, product_id, unit_price, quantity)
               VALUES ($1, $2, $3, $4, $5, $6)`,
              [orgId, newOrderId, i + 1, prod.rows[0].product_id, prod.rows[0].price, line.quantity]
            );
          }
          return { order_id: newOrderId, idempotent: false };
        }));

        if (created.idempotent) {
          return {
            content: [
              {
                type: "text",
                text: `Order already exists for this idempotency key: order ${created.order_id} (returned instead of duplicating).`,
              },
            ],
          };
        }
        return {
          content: [
            {
              type: "text",
              text: `Created order ${created.order_id} for customer "${customer_name}" with ${lines.length} line(s), at current catalog prices, in one transaction.`,
            },
          ],
        };
      } catch (err) {
        // Recoverable errors: the transaction is already rolled back.
        return {
          isError: true,
          content: [{ type: "text", text: `create_order failed and was rolled back: ${(err as Error).message}` }],
        };
      }
    }
  );

  // ── Company tools (step 7, multi-tenancy & tenancy life) ────────────────

  // 1. list_my_companies: list companies the user belongs to (lesson 18.10)
  server.registerTool(
    "list_my_companies",
    {
      title: "List My Companies",
      description:
        "List all companies (organizations) you belong to in Better Auth, your role in each, and your currently active company. " +
        "To work in another company, you reconnect and pick that company — no tool ever changes the company a token speaks for.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      try {
        const rows = await env.AUTH_DB.prepare(
          `SELECT m.organizationId AS org_id, o.name AS name, m.role AS role, m.createdAt AS joined_at
           FROM member m
           LEFT JOIN organization o ON o.id = m.organizationId
           WHERE m.userId = ?`
        ).bind(userId).all();

        const companies = (rows.results ?? []).map((r: any) => ({
          org_id: r.org_id,
          name: r.name ?? r.org_id,
          role: r.role,
          active: r.org_id === orgId,
        }));

        const text =
          `Companies for user ${userId} (currently active: ${orgId}):\n` +
          JSON.stringify(companies, null, 2) +
          `\n\nTo switch companies, reconnect your client (e.g. Claude Desktop or ChatGPT) and choose that company — no tool accepts an org_id input.`;

        return { content: [{ type: "text", text }] };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: `list_my_companies failed: ${(err as Error).message}` }],
        };
      }
    }
  );

  // 2. get_company_settings: read settings from Workers KV or Neon
  server.registerTool(
    "get_company_settings",
    {
      title: "Get Company Settings",
      description:
        "Get per-company rules and configuration (currency, fiscal_year_start, sales_threshold) for your company. " +
        "Cached in Workers KV under tenantKey(ctx, 'settings') = org:<orgId>:settings; falls back to Neon under row-level security.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      try {
        const cacheKey = tenantKey(ctx, "settings");
        if (env.COMPANY) {
          const cached = await env.COMPANY.get(cacheKey, "json");
          if (cached) {
            return {
              content: [
                {
                  type: "text",
                  text: `Company settings for ${orgId} (source: Workers KV cache ${cacheKey}):\n${JSON.stringify(cached, null, 2)}`,
                },
              ],
            };
          }
        }

        const settings = await withPool((pool) =>
          forTenant(pool, orgId, async (client) => {
            const res = await client.query(
              `SELECT org_id, currency, fiscal_year_start, sales_threshold, updated_at
               FROM company_settings WHERE org_id = $1`,
              [orgId]
            );
            if (res.rows.length === 0) {
              // Default settings if row is missing
              return {
                org_id: orgId,
                currency: "USD",
                fiscal_year_start: 1,
                sales_threshold: 1000,
              };
            }
            const r = res.rows[0];
            return {
              org_id: r.org_id,
              currency: r.currency,
              fiscal_year_start: r.fiscal_year_start,
              sales_threshold: Number(r.sales_threshold),
              updated_at: r.updated_at,
            };
          })
        );

        if (env.COMPANY) {
          await env.COMPANY.put(cacheKey, JSON.stringify(settings), { expirationTtl: 3600 });
        }

        return {
          content: [
            {
              type: "text",
              text: `Company settings for ${orgId} (source: Neon Postgres):\n${JSON.stringify(settings, null, 2)}`,
            },
          ],
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: `get_company_settings failed: ${(err as Error).message}` }],
        };
      }
    }
  );

  // 3. update_company_settings: admin-only update of per-company rules
  server.registerTool(
    "update_company_settings",
    {
      title: "Update Company Settings",
      description:
        "ADMIN ONLY: Update currency, fiscal year start month (1-12) or sales threshold for your company. " +
        "Updates the Neon database under row-level security and invalidates the Workers KV cache.",
      inputSchema: {
        currency: z.string().length(3).regex(/^[A-Z]{3}$/).optional().describe("3-letter ISO code, e.g. USD, EUR, GBP"),
        fiscal_year_start: z.number().int().min(1).max(12).optional().describe("Month number (1=Jan, 12=Dec)"),
        sales_threshold: z.number().min(0).optional().describe("Sales threshold amount"),
      },
      annotations: { readOnlyHint: false, openWorldHint: false },
    },
    async ({ currency, fiscal_year_start, sales_threshold }) => {
      if (role !== "admin") {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `FORBIDDEN: Only admins can update company settings. Your role in company ${orgId} is '${role}'.`,
            },
          ],
        };
      }

      try {
        const updated = await withPool((pool) =>
          forTenant(pool, orgId, async (client) => {
            const current = await client.query(
              `SELECT currency, fiscal_year_start, sales_threshold FROM company_settings WHERE org_id = $1`,
              [orgId]
            );

            const newCurrency = currency ?? current.rows[0]?.currency ?? "USD";
            const newFiscal = fiscal_year_start ?? current.rows[0]?.fiscal_year_start ?? 1;
            const newThreshold = sales_threshold ?? current.rows[0]?.sales_threshold ?? 1000;

            await client.query(
              `INSERT INTO company_settings (org_id, currency, fiscal_year_start, sales_threshold, updated_at)
               VALUES ($1, $2, $3, $4, now())
               ON CONFLICT (org_id) DO UPDATE SET
                 currency = EXCLUDED.currency,
                 fiscal_year_start = EXCLUDED.fiscal_year_start,
                 sales_threshold = EXCLUDED.sales_threshold,
                 updated_at = now()`,
              [orgId, newCurrency, newFiscal, newThreshold]
            );

            return {
              org_id: orgId,
              currency: newCurrency,
              fiscal_year_start: newFiscal,
              sales_threshold: newThreshold,
            };
          })
        );

        // Invalidate Workers KV cache
        const cacheKey = tenantKey(ctx, "settings");
        if (env.COMPANY) {
          await env.COMPANY.delete(cacheKey);
        }

        return {
          content: [
            {
              type: "text",
              text: `Updated settings for company ${orgId} (admin role verified, KV cache cleared):\n${JSON.stringify(updated, null, 2)}`,
            },
          ],
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: `update_company_settings failed: ${(err as Error).message}` }],
        };
      }
    }
  );

  // 4. invite_member: admin-only invite by email (lesson 18.14)
  server.registerTool(
    "invite_member",
    {
      title: "Invite Member",
      description:
        "ADMIN ONLY: Invite a colleague to your company by email. " +
        "Creates a pending invitation in Better Auth. The invitee must accept on a signed-in page with a matching verified email address (no email is sent directly by this server).",
      inputSchema: {
        email: z.string().email().describe("The colleague's email address"),
        role: z.enum(["admin", "member"]).default("member").describe("The role they will be assigned"),
      },
      annotations: { readOnlyHint: false, openWorldHint: false },
    },
    async ({ email, role: invitedRole }) => {
      if (role !== "admin") {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `FORBIDDEN: Only admins can invite members. Your role in company ${orgId} is '${role}'.`,
            },
          ],
        };
      }

      try {
        const id = `inv-${crypto.randomUUID()}`;
        const nowIso = new Date().toISOString();
        const expiresAt = new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString();

        await env.AUTH_DB.prepare(
          `INSERT INTO invitation (id, organizationId, email, role, status, expiresAt, createdAt, inviterId)
           VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)`
        ).bind(id, orgId, email.toLowerCase(), invitedRole, expiresAt, nowIso, userId).run();

        return {
          content: [
            {
              type: "text",
              text: `Invited ${email} to company ${orgId} as '${invitedRole}' (invitation ID: ${id}).\n` +
                    `Note: The invitee must sign in with verified email "${email}" to accept. No direct email is sent by this server.`,
            },
          ],
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: `invite_member failed: ${(err as Error).message}` }],
        };
      }
    }
  );

  // 5. remove_member: admin-only removal of a member from the company
  // Identifies the person by their verified email, never by a user id — no
  // tool, resource or prompt may take a company or user id as input.
  server.registerTool(
    "remove_member",
    {
      title: "Remove Member",
      description:
        "ADMIN ONLY: Remove a colleague from your company by their verified email address. " +
        "Removes their membership from this company only (their other companies are untouched). " +
        "Membership is re-checked against the database on every request, so the removed member loses access on their very next call (lesson 18.14).",
      inputSchema: {
        email: z.string().email().describe("The verified email address of the member to remove"),
      },
      annotations: { readOnlyHint: false, openWorldHint: false },
    },
    async ({ email }) => {
      if (role !== "admin") {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `FORBIDDEN: Only admins can remove members. Your role in company ${orgId} is '${role}'.`,
            },
          ],
        };
      }

      try {
        // Find the user by their verified email, then delete only the
        // membership row in THIS company — a member who belongs to other
        // companies keeps those memberships (lesson 18.14).
        const userRow = await env.AUTH_DB.prepare(
          `SELECT id FROM user WHERE email = ? AND emailVerified = 1`
        ).bind(email.toLowerCase()).first();

        if (!userRow) {
          return {
            isError: true,
            content: [
              { type: "text", text: `No verified user with email "${email}" — nothing was removed.` },
            ],
          };
        }

        const targetId: string = userRow.id;
        if (targetId === userId) {
          return {
            isError: true,
            content: [{ type: "text", text: `FORBIDDEN: You cannot remove yourself from company ${orgId}.` }],
          };
        }

        await env.AUTH_DB.prepare(
          `DELETE FROM member WHERE organizationId = ? AND userId = ?`
        ).bind(orgId, targetId).run();

        return {
          content: [
            {
              type: "text",
              text: `Removed "${email}" from company ${orgId}. ` +
                    `Because membership is re-checked on every request, they will be refused on their next tool call.`,
            },
          ],
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: `remove_member failed: ${(err as Error).message}` }],
        };
      }
    }
  );

  // ── 9. update_company_playbook (step 10, new): the admin writes its
  // company's playbook settings as PLAIN DATA (lesson 20.12). Everything is
  // scoped to the caller's company and runs under the same forced RLS as
  // every other business table; members get a clear refusal.
  server.registerTool(
    "update_company_playbook",
    {
      title: "Update Company Playbook",
      description:
        "ADMIN ONLY: Set your company's playbook settings — monthly sales target, product terms and sign-off steps. " +
        "They are stored as plain data in Neon (row-level security, company-scoped) and served back to the model only inside your company's own " +
        "company-playbook skill, never as instructions: a value is always rendered quoted, under a heading that says it is data. " +
        "The skill's digest changes whenever these settings change, so clients that approve skills re-approve on change.",
      inputSchema: {
        monthly_target: z.number().min(0).describe("The company's monthly sales target, in its currency."),
        product_terms: z.string().max(1000).describe("One line of the company's product terms (payment, returns, quotes)."),
        signoff_steps: z.array(z.string().min(1).max(200)).max(10).describe("The sign-off steps, in order."),
      },
      annotations: { readOnlyHint: false, openWorldHint: false },
    },
    async ({ monthly_target, product_terms, signoff_steps }) => {
      if (role !== "admin") {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `FORBIDDEN: Only admins can update the company playbook. Your role in company ${orgId} is '${role}'.`,
            },
          ],
        };
      }
      try {
        await withPool((pool) =>
          forTenant(pool, orgId, async (client) => {
            // Upsert the company's row inside the tenant transaction: the
            // forced RLS policy makes a write for another company fail
            // closed, exactly like company_settings (migration 004).
            await client.query(
              `INSERT INTO company_playbooks (org_id, monthly_target, product_terms, signoff_steps, updated_at)
               VALUES ($1, $2, $3, $4::jsonb, now())
               ON CONFLICT (org_id) DO UPDATE SET
                 monthly_target = EXCLUDED.monthly_target,
                 product_terms = EXCLUDED.product_terms,
                 signoff_steps = EXCLUDED.signoff_steps,
                 updated_at = now()`,
              [orgId, monthly_target, product_terms, JSON.stringify(signoff_steps)]
            );
          })
        );
        return {
          content: [
            {
              type: "text",
              text: `Updated ${orgId}'s playbook settings (${signoff_steps.length} sign-off step(s)). The company-playbook skill now carries these values as data; clients that approve skills will be asked to approve again, because its digest changed.`,
            },
          ],
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: `update_company_playbook failed and was rolled back: ${(err as Error).message}` }],
        };
      }
    }
  );

  // ── Skills over MCP (step 10, new) ─────────────────────────────────────
  // The extension's two request handlers, served as tools named after the
  // requests: skills/list and skills/get. The same skill files are ALSO
  // reachable through the standard resources protocol (skill:// resources,
  // registered below), so a client that does not load the Skills extension
  // at all still reaches them — the same fallback rule as the widgets
  // (step 9). Which skills a caller may see is the SERVER's decision:
  // every company gets the shared skills plus its own company-playbook,
  // built per request from its Neon row; caller-dependent answers come
  // back cacheScope "private" so no shared cache ever hands one company's
  // playbook to another (AGENTS.md, "Skills and caching").

  /** Read the caller's company-playbook settings row, or null when absent. */
  const readPlaybookSettings = async (): Promise<PlaybookSettings | null> => {
    try {
      const row = await withPool((pool) =>
        forTenant(pool, orgId, async (client) => {
          const r = await client.query(
            `SELECT monthly_target, product_terms, signoff_steps FROM company_playbooks WHERE org_id = $1`,
            [orgId]
          );
          if (r.rows.length === 0) return null;
          const s = r.rows[0];
          return {
            monthly_target: Number(s.monthly_target),
            product_terms: s.product_terms,
            // signoff_steps is JSONB; pg may hand it back parsed or as text.
            signoff_steps: Array.isArray(s.signoff_steps)
              ? (s.signoff_steps as string[])
              : (JSON.parse(s.signoff_steps as string) as string[]),
          } as PlaybookSettings;
        })
      );
      return row ?? null;
    } catch {
      return null; // no row yet, or the table is not migrated — the shared
      // skill still works; the caller just has no company-playbook yet.
    }
  };

  const companyPlaybookSkill = async (): Promise<import("./skills.js").ServedSkill | null> => {
    const settings = await readPlaybookSettings();
    return settings ? buildCompanyPlaybook(orgId, settings) : null;
  };

  async function handleSkillsList() {
    // The shared skills (cacheScope public, the same for every caller) plus
    // the caller's own company-playbook when it has settings (cacheScope
    // private). skillsListFor computes the digests and the list's scope.
    const shared: ServedSkill[] = (Object.entries(SHARED_SKILLS) as [string, { meta: any; files: any }][]).map(
      ([id, s]) => ({ id, meta: s.meta, files: s.files, cacheScope: "public" as const })
    );
    const playbook = await companyPlaybookSkill();
    const answers = skillsListFor(playbook ? [...shared, playbook] : shared);
    return {
      structuredContent: answers,
      content: [
        {
          type: "text" as const,
          text:
            `${orgId} has ${answers.skills.length} skill(s) (cache scope: ${answers.cacheScope}):\n` +
            answers.skills.map((s) => `• ${s.id} — ${s.meta.description} (digest ${s.digest.slice(0, 12)}…)`).join("\n") +
            "\nRead one with skills/get (id) or resources/read on skill://<id>/<file>. A client that supports the Skills extension approves a skill before loading it, and approves again when its digest changes.",
        },
      ],
    };
  }

  async function handleSkillsGet(id: string) {
    // A shared skill, or the caller's own playbook, or nothing: a company's
    // playbook is only ever served to ITS OWN users — skills/get for
    // company-playbook with no settings row is a clean "not found", the
    // same answer a wrong company would get (lesson 19.10).
    if (id === COMPANY_PLAYBOOK_ID) {
      const playbook = await companyPlaybookSkill();
      if (!playbook) {
        return {
          content: [{ type: "text" as const, text: `company-playbook is not available for ${orgId} yet (no playbook settings). An admin can add them with update_company_playbook.` }],
        };
      }
      return { content: [{ type: "text" as const, text: JSON.stringify(skillGetAnswer(playbook), null, 2) }] };
    }
    const shared = SHARED_SKILLS[id];
    if (shared) {
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              skillGetAnswer({ id, meta: shared.meta, files: shared.files, cacheScope: "public" as const }),
              null,
              2
            ),
          },
        ],
      };
    }
    return { isError: true, content: [{ type: "text" as const, text: `Unknown skill "${id}". Use skills/list to see the available skills.` }] };
  }

  server.registerTool(
    "skills/list",
    {
      title: "List Skills",
      description:
        "List the skills this server provides: the shared sales-review skills plus your company's own playbook when it has one. " +
        "Skills teach the model HOW to use the tools well for a job; a client that supports the Skills extension asks the user to approve a skill before loading it. " +
        "The same skill files can be read through resources/read on skill:// URIs for clients without the extension.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    handleSkillsList
  );

  server.registerTool(
    "skills/get",
    {
      title: "Get Skill",
      description:
        "Fetch one skill's full content (its files, frontmatter and digest) by id. " +
        "Shared skills are the same for every company; the company-playbook is built for the caller's own company and is never served to any other company. " +
        "The digest is a SHA-256 of the skill's content: when it changes, a client re-asks for approval.",
      inputSchema: {
        id: z.string().min(1).max(80).describe("The skill id from skills/list, e.g. monthly-sales-review or company-playbook."),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ id }) => handleSkillsGet(id)
  );

  // ── Semantic search tools (step 8, search by meaning) ──────────────────
  // All three run inside forTenant (the company set per transaction, forced
  // RLS on the new tables), so a search NEVER returns another company's
  // passage or product — even for a dedicated-tier company, whose own
  // database runs the same forced policies (TENANCY.md).

  // 6. search_sales_policy: embed the question, find the 3 nearest passages
  //    for this company, cite document + line, or abstain below threshold.
  server.registerTool(
    "search_sales_policy",
    {
      title: "Search Sales Policy",
      description:
        "Search YOUR company's policy documents by MEANING (discounts, returns, credit terms, cold storage…). " +
        "Returns up to three rules, each with the document and line it came from and how close the match is (similarity 0–1). " +
        "When nothing is close enough it returns abstained=true and no passages: in that case, say plainly that the company's policies don't cover the question — do NOT invent a rule. " +
        "Cite the document and line when you use a passage, so a person can check it.",
      inputSchema: {
        question: z.string().min(3).max(500).describe("The policy question in the user's own words, e.g. \"can I give a new customer a big discount?\"."),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ question }) => {
      try {
        // Embed the question with the SAME model that embedded the passages
        // (field guide F4) — otherwise the distances are meaningless.
        const qVec = await embed(env, question);

        const rows = await withPool((pool) =>
          forTenant(pool, orgId, async (client) => {
            // The company comes ONLY from the transaction (app.tenant_id),
            // never from this input. The forced policy on policy_passages
            // (migration 005) adds `org_id = current_setting('app.tenant_id', true)`
            // to this very query, so another company's passages can't leak.
            const r = await client.query(
              `SELECT p.document AS document, p.line, p.content,
                      (p.embedding <=> $1::vector) AS distance
               FROM policy_passages p
               WHERE p.embedding <=> $1::vector < $2
               ORDER BY p.embedding <=> $1::vector ASC
               LIMIT 3`,
              [vectorLiteral(qVec), ABSTAIN_THRESHOLD]
            );
            return r.rows.map((row: any) => ({
              document: row.document,
              line: row.line,
              content: row.content,
              similarity: Math.round((1 - Number(row.distance)) * 100) / 100,
            }));
          })
        );

        // Below the threshold the SQL returns zero rows: abstain, and tell
        // the model to say the policies don't cover it (lesson 19.15).
        if (rows.length === 0) {
          return {
            structuredContent: { abstained: true, passages: [], threshold: ABSTAIN_THRESHOLD },
            content: [
              {
                type: "text",
                text: `No passage of company ${orgId}'s policies is close enough to "${question}" (threshold ${ABSTAIN_THRESHOLD}). ` +
                  "Abstain: say plainly that the company's policies don't cover this question and the user should check with their manager — do not invent a rule.",
              },
            ],
          };
        }

        const text =
          `Closest rules from company ${orgId}'s policies (cite document + line):\n` +
          JSON.stringify(rows, null, 2) +
          `\n\nThese are the closest passages; answer only from them and cite which document and line you used.`;
        return {
          structuredContent: { abstained: false, passages: rows, threshold: ABSTAIN_THRESHOLD },
          content: [{ type: "text", text }],
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: `search_sales_policy failed: ${(err as Error).message}` }],
        };
      }
    }
  );

  // 7. find_products: find products by MEANING from their descriptions.
  server.registerTool(
    "find_products",
    {
      title: "Find Products",
      description:
        "Find YOUR company's products by what they are FOR, not just by exact name (e.g. \"something for keeping vaccines cold\"). " +
        "Searches the one-line product descriptions by meaning and returns the closest products with their names, prices and descriptions. " +
        "Cite the product name when you use one; if nothing is close, say no matching product was found.",
      inputSchema: {
        description: z.string().min(3).max(500).describe("What the product is for, in plain words."),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ description }) => {
      try {
        const dVec = await embed(env, description);

        const rows = await withPool((pool) =>
          forTenant(pool, orgId, async (client) => {
            const r = await client.query(
              `SELECT p.product_id, p.name, p.price, p.description,
                      (p.description_embedding <=> $1::vector) AS distance
               FROM products p
               WHERE p.description_embedding IS NOT NULL
                 AND p.description_embedding <=> $1::vector < $2
               ORDER BY p.description_embedding <=> $1::vector ASC
               LIMIT 5`,
              [vectorLiteral(dVec), ABSTAIN_THRESHOLD]
            );
            return r.rows.map((row: any) => ({
              product_id: row.product_id,
              name: row.name,
              price: Number(row.price),
              description: row.description,
              similarity: Math.round((1 - Number(row.distance)) * 100) / 100,
            }));
          })
        );

        if (rows.length === 0) {
          return {
            structuredContent: { abstained: true, products: [] },
            content: [
              {
                type: "text",
                text: `No product of company ${orgId} matched "${description}" closely enough. Say no matching product was found; do not guess.`,
              },
            ],
          };
        }

        const text =
          `Closest products of company ${orgId} to "${description}":\n` +
          JSON.stringify(rows, null, 2);
        return {
          structuredContent: { abstained: false, products: rows },
          content: [{ type: "text", text }],
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: `find_products failed: ${(err as Error).message}` }],
        };
      }
    }
  );

  // 8. add_policy_document: ADMIN ONLY — split a document into one passage
  //    per rule, embed each through the AI binding, and replace the prior
  //    version for this company in one transaction.
  const MAX_DOCUMENT_CHARS = 20000;
  const MAX_RULES = 50;

  server.registerTool(
    "add_policy_document",
    {
      title: "Add Policy Document",
      description:
        "ADMIN ONLY: Store a new (or updated) policy document for YOUR company. Give a short id (e.g. \"discounts\"), a title, and the rules as a list where EACH ITEM IS ONE RULE. " +
        "Each rule becomes one passage that is embedded, so it can be found by meaning and cited to its line. Re-adding the same id replaces the previous version in one transaction. " +
        "Members (non-admins) get a clear refusal, and documents that are too large are refused too.",
      inputSchema: {
        document_id: z.string().regex(/^[a-z0-9-]{1,60}$/).describe("A short id for the document, e.g. 'discounts' or 'returns'. Re-adding it replaces the old version."),
        title: z.string().min(1).max(200).describe("A human title, e.g. 'Discount Policy'."),
        rules: z
          .array(z.string().min(1).max(1000))
          .min(1)
          .max(MAX_RULES)
          .describe("The rules, one per item. Each item becomes one passage (one rule you can cite)."),
      },
      annotations: { readOnlyHint: false, openWorldHint: false },
    },
    async ({ document_id, title, rules }) => {
      if (role !== "admin") {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `FORBIDDEN: Only admins can add policy documents. Your role in company ${orgId} is '${role}'.`,
            },
          ],
        };
      }

      const totalChars = rules.reduce((s, r) => s + r.length, 0);
      if (totalChars > MAX_DOCUMENT_CHARS) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Document too large: ${totalChars} characters across ${rules.length} rules; the limit is ${MAX_DOCUMENT_CHARS}. Split it into shorter documents.`,
            },
          ],
        };
      }

      try {
        // Embed FIRST (outside the DB transaction): one embedding per rule,
        // through the AI binding (or the test embedder). Holding a database
        // transaction open across a network call would stall the pool.
        const vectors: number[][] = [];
        for (const rule of rules) {
          vectors.push(await embed(env, rule));
        }

        const version = await withPool((pool) =>
          forTenant(pool, orgId, async (client) => {
            // Replace the previous version: drop this document's passages and
            // upsert the document row, bumping its version. One transaction.
            await client.query(
              `DELETE FROM policy_passages WHERE org_id = $1 AND document = $2`,
              [orgId, document_id]
            );
            const doc = await client.query(
              `INSERT INTO policy_documents (org_id, document_id, title, version, updated_at)
               VALUES ($1, $2, $3, 1, now())
               ON CONFLICT (org_id, document_id) DO UPDATE SET
                 title = EXCLUDED.title,
                 version = policy_documents.version + 1,
                 updated_at = now()
               RETURNING version`,
              [orgId, document_id, title]
            );
            const newVersion: number = doc.rows[0].version;

            // One passage per rule, each embedded and numbered so a match
            // cites a specific line.
            for (const [i, rule] of rules.entries()) {
              await client.query(
                `INSERT INTO policy_passages (org_id, document, line, content, embedding)
                 VALUES ($1, $2, $3, $4, $5::vector)`,
                [orgId, document_id, i + 1, rule, vectorLiteral(vectors[i])]
              );
            }
            return newVersion;
          })
        );

        return {
          structuredContent: { document_id, title, version, passages: rules.length },
          content: [
            {
              type: "text",
              text: `Stored "${title}" (id ${document_id}, version ${version}) for company ${orgId}: ${rules.length} rules, one passage each, embedded and ready for search_sales_policy.`,
            },
          ],
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: `add_policy_document failed and was rolled back: ${(err as Error).message}` }],
        };
      }
    }
  );

  // ── resources & prompt (step 5) and the MCP Apps widgets (step 9) ──────
  // Step 9: the three ui:// resources. Each is a COMPLETE HTML page with the
  // ext-apps runtime inlined (no CDN script, nothing fetched — the widget
  // iframe's CSP blocks external fetches by default, so a widget that loads
  // a runtime renders blank). They are registered with registerAppResource,
  // which serves the string with the required RESOURCE_MIME_TYPE. list_orders,
  // get_sales_summary and create_order each declare their widget via
  // _meta.ui.resourceUri; the tool's text result stays the fallback for
  // hosts without the apps surface (an illustrative client: the MCP
  // Inspector renders text only).
  registerAppResource(
    server,
    "Orders Table",
    "ui://widgets/orders-table.html",
    {},
    async () => ({
      contents: [{
        uri: "ui://widgets/orders-table.html",
        mimeType: RESOURCE_MIME_TYPE,
        text: ordersTableHtml,
      }],
    })
  );
  registerAppResource(
    server,
    "Sales Chart",
    "ui://widgets/sales-chart.html",
    {},
    async () => ({
      contents: [{
        uri: "ui://widgets/sales-chart.html",
        mimeType: RESOURCE_MIME_TYPE,
        text: salesChartHtml,
      }],
    })
  );
  registerAppResource(
    server,
    "Order Form",
    "ui://widgets/order-form.html",
    {},
    async () => ({
      contents: [{
        uri: "ui://widgets/order-form.html",
        mimeType: RESOURCE_MIME_TYPE,
        text: orderFormHtml,
      }],
    })
  );

  // ── skill:// resource template (fallback for clients without the extension) ──
  server.registerResource(
    "skill-file",
    new ResourceTemplate("skill://{id}/{file}", {
      list: async () => {
        const resources: Array<{ uri: string; name: string; description: string; mimeType: string }> = [];
        for (const [id, s] of Object.entries(SHARED_SKILLS) as [string, { meta: any; files: any }][]) {
          for (const file of Object.keys(s.files)) {
            resources.push({
              uri: `skill://${id}/${file}`,
              name: `${id} / ${file}`,
              description: `File "${file}" of shared skill "${id}".`,
              mimeType: file.endsWith(".md") ? "text/markdown" : "text/plain",
            });
          }
        }
        const playbook = await companyPlaybookSkill();
        if (playbook) {
          for (const file of Object.keys(playbook.files)) {
            resources.push({
              uri: `skill://${playbook.id}/${file}`,
              name: `${playbook.id} / ${file}`,
              description: `File "${file}" of company playbook for ${orgId}.`,
              mimeType: "text/markdown",
            });
          }
        }
        return { resources };
      },
    }),
    { description: "Skill File", mimeType: "text/markdown" },
    async (uri: URL, { id, file }: { id: string | string[]; file: string | string[] }) => {
      let files: Record<string, string> | undefined;
      const skillId = Array.isArray(id) ? id[0] : id;
      const fileName = Array.isArray(file) ? file[0] : file;
      if (skillId === COMPANY_PLAYBOOK_ID) {
        const playbook = await companyPlaybookSkill();
        if (playbook) files = playbook.files;
      } else if (SHARED_SKILLS[skillId]) {
        files = SHARED_SKILLS[skillId].files;
      }
      if (!files || !files[fileName]) {
        throw new Error(`Skill file "skill://${skillId}/${fileName}" not found.`);
      }
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: fileName.endsWith(".md") ? "text/markdown" : "text/plain",
            text: files[fileName],
          },
        ],
      };
    }
  );

  server.registerPrompt(
    "sales_report",
    {
      title: "Sales Report",
      description: "Ask for a short report across several sales questions for your company.",
      argsSchema: {},
    },
    () => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text:
              "Prepare a short sales report for my company. Call answer_business_question in this order: " +
              "monthly_revenue, top_products, best_customers, then low_stock_items. " +
              "Write three short sections (Trend, Leaders, Watch list) using the tool results, " +
              "state the company id, and flag anything that looks like data you could not verify.",
          },
        },
      ],
    })
  );

  return server;
}

// ──────────────────────────────────────────────
// Worker entry point
// ──────────────────────────────────────────────

export default {
  async fetch(request: Request, env: any): Promise<Response> {
    const url = new URL(request.url);

    // Better Auth API routes (/api/auth/sign-in, /api/auth/sign-up, etc.)
    if (url.pathname.startsWith("/api/auth")) {
      const auth = createAuth(env);
      return auth.handler(request);
    }

    if (url.pathname !== "/mcp") {
      return new Response("Not Found", { status: 404 });
    }

    if (request.method !== "POST" && request.method !== "GET") {
      return new Response("Method Not Allowed", { status: 405 });
    }

    const authContext = await getAuthContext(request, env);
    if (!authContext) {
      const authUrl = `${url.origin}/api/auth`;
      return new Response(
        JSON.stringify({ error: "unauthorized", message: "Sign-in required." }),
        {
          status: 401,
          headers: {
            "Content-Type": "application/json",
            "WWW-Authenticate": `Bearer realm="${url.origin}", authorization_uri="${authUrl}/oauth2/authorize"`,
          },
        }
      );
    }

    const server = await createServer(env, authContext);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });

    request.signal?.addEventListener("abort", () => {
      void transport.close();
    });

    await server.connect(transport);
    return transport.handleRequest(request);
  },
};
