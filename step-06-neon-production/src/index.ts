import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import type { PoolClient } from "pg";
import { createAuth } from "./auth.js";
import { getPool } from "./neon.js";
import { forTenant } from "./tenant.js";

// ──────────────────────────────────────────────
// Auth context (carried over from step 4)
// ──────────────────────────────────────────────

/**
 * Identify the caller from the Better Auth session.
 * The company (orgId) comes ONLY from the verified session — no tool,
 * resource or prompt ever takes a company or user ID as input.
 */
async function getAuthContext(request: Request, env: any) {
  const auth = createAuth(env);
  const session = await auth.api.getSession({ headers: request.headers });

  if (!session) return null;

  const { user, session: sessionData } = session;

  // The user's active company. If they're not in one yet, they work in their
  // personal workspace (which we treat as a company named personal-<userId>).
  const orgId = sessionData.activeOrganizationId || `personal-${user.id}`;

  const role = sessionData.activeOrganizationId ? (sessionData.role || "member") : "admin";

  return { userId: user.id, orgId, role };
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
    flat: () => ({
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
  return z.enum(QUESTIONS.map((q) => q.key));
}

// ──────────────────────────────────────────────
// The MCP server
// ──────────────────────────────────────────────

async function createServer(env: any, context: { userId: string; orgId: string; role: string }) {
  const { userId, orgId } = context;
  const pool = getPool(env);

  const server = new McpServer(
    {
      name: "learn-mcp-step-06",
      version: "0.1.0",
    },
    {
      instructions: `You are Stockroom's sales assistant, backed by Neon Postgres reached through Cloudflare Hyperdrive as a least-privilege role, with forced row-level security.
Every tool is scoped to the signed-in user's company (${orgId}); list tools page with a cursor and summarize, and create_order validates and writes in one transaction.
Use describe_schema to explain the design, answer_business_question for the ten named questions, compare_designs to see why the old spreadsheet was unreliable, list_orders to page through orders, get_sales_summary for compact totals, and create_order to record a new order.
You never write SQL yourself: the questions are a fixed, reviewed set of parameterized queries.`,
    }
  );

  // ── describe_schema (carried over from step 5) ─────────────────────────
  server.registerTool(
    "describe_schema",
    {
      title: "Describe Schema",
      description:
        "Explain the sales database design: the normalized tables (customers, categories, products, orders, order_items) and the raw staging table, with the row-level security and least-privilege role that keep each company's rows apart.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      const text =
        `Sales schema for company ${orgId} (one Neon branch, org_id in every key, forced row-level security):\n\n` +
        [
          "• customers [(org_id, customer_id)] — one row per customer: name, email, city. The city is stored ONCE per customer — that is the 3NF fix.",
          "• categories [(org_id, category_id)] — one row per product category.",
          "• products [(org_id, product_id)] — one row per product: name, category, CURRENT catalog price, stock.",
          "• orders [(org_id, order_id)] — one row per order: which customer, when, plus an idempotency_key so retries do not duplicate.",
          "• order_items [(org_id, order_id, item_no)] — one row per order line: product, quantity and the unit_price PAID that day — the copy we keep on purpose.",
          "• staging.flat_sales [line_no] — the raw spreadsheet, kept for compare_designs.",
        ].join("\n") +
        "\n\nProduction: the Worker connects through Cloudflare Hyperdrive (pooled) as the step06_connector role (no BYPASSRLS, no TRUNCATE, no schema changes), and every query runs inside one transaction that sets the company with set_config('app.tenant_id', …, true); the forced policies filter every row to that company.";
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
        const result = await forTenant(pool, orgId, async (client) => {
          const norm = await q.normalized(client, orgId);
          const flat = await q.flat(client, orgId);
          return { norm, flat };
        });
        const rows = result.norm.rows ?? [];
        if (rows.length === 0) {
          return {
            content: [
              {
                type: "text",
                text: `${q.label}: no rows for ${orgId} yet. The demo company ('demo-org') has data; run db/seed-demo.mjs to copy it into your company.`,
              },
            ],
          };
        }
        const text =
          `${q.label} — company ${orgId} (normalized tables)\n` +
          JSON.stringify(rows, null, 2) +
          (result.norm.note ? `\n\nNote: ${result.norm.note}` : "");
        return {
          content: [
            { type: "text", text },
            {
              type: "resource",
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
          content: [{ type: "text", text: `Query failed: ${(err as Error).message}` }],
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
        const { norm, flat } = await forTenant(pool, orgId, async (client) => {
          const norm = await q.normalized(client, orgId);
          const flat = await q.flat(client, orgId);
          return { norm, flat };
        });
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
        "Results are a page of at most 20 orders plus a cursor to the next page and a one-line summary — never the whole table.",
      inputSchema: {
        from_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Only orders on or after this date (YYYY-MM-DD)."),
        to_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Only orders on or before this date (YYYY-MM-DD)."),
        customer_contains: z.string().max(200).optional().describe("Case-insensitive match on the customer's name."),
        product_contains: z.string().max(200).optional().describe("Case-insensitive match on any product name in the order."),
        cursor: z.string().optional().describe("The next_cursor from a previous page; omit for the first page."),
        limit: z.number().int().min(1).max(20).default(20),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ from_date, to_date, customer_contains, product_contains, cursor, limit }) => {
      try {
        // Cursor is an opaque base64 of (order_date, order_id) — the stable
        // pagination key; org scope comes from the transaction, never the input.
        const after = cursor
          ? JSON.parse(Buffer.from(cursor, "base64").toString("utf-8"))
          : null;

        const { rows, count } = await forTenant(pool, orgId, async (client) => {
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
        });

        const text =
          `Orders for ${orgId}: page of ${rows.length} (total matching: ${count})\n` +
          JSON.stringify(rows, null, 2) +
          (next_cursor ? `\n\nNext page: pass cursor "${next_cursor}".` : "\n\nThis is the last page.");
        return {
          content: [
            { type: "text", text },
            {
              type: "resource",
              resource: {
                uri: "sales://orders-list",
                mimeType: "application/json",
                text: JSON.stringify({ count, rows, next_cursor }, null, 2),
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
        "Fits the model's context: a few rows of totals, not the full order history.",
      inputSchema: {
        group_by: z.enum(["month", "product", "customer"]).default("month"),
        from_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        to_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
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

        const rows = await forTenant(pool, orgId, async (client) =>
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
        );
        const result = (rows as any).rows.map((r: any) => ({ ...r, revenue: Number(r.revenue) }));
        const totalRevenue = result.reduce((s: number, r: any) => s + r.revenue, 0);
        return {
          content: [
            {
              type: "text",
              text: `Sales summary for ${orgId}, grouped by ${group_by} (total revenue ${totalRevenue.toFixed(2)}):\n${JSON.stringify(result, null, 2)}`,
            },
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
        "If any line fails, the whole order is rolled back — you never get a half-written order. Retrying with the same idempotency_key returns the original order instead of duplicating it.",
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
    },
    async ({ customer_name, lines, idempotency_key }) => {
      try {
        const created = await forTenant(pool, orgId, async (client) => {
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
        });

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

  // ── resources & prompt (carried over from step 5) ──────────────────────
  server.registerResource(
    "sales-question",
    new ResourceTemplate("sales://{" + "key}", {
      list: async () => {
        const resources = QUESTIONS.map((q) => ({
          uri: `sales://${q.key}`,
          name: q.label,
          description: `The answer to "${q.label}" for company ${orgId}.`,
          mimeType: "application/json",
        }));
        return { resources };
      },
    }),
    { name: "Sales Question", mimeType: "application/json" },
    async (uri, variables) => {
      const key = variables.key as string;
      const q = questionByKey(key);
      if (!q) throw new Error(`Unknown question "${key}"`);
      const result = await forTenant(pool, orgId, (client) => q.normalized(client, orgId));
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify({ question: q.key, label: q.label, rows: result.rows ?? [] }, null, 2),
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
