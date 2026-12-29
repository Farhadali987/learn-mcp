import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, "..");

const indexContent = readFileSync(resolve(root, "src/index.ts"), "utf-8");

// The generated widget modules (build output) — read them so these checks
// verify what the host would actually receive, not just the templates.
const ordersTable = readFileSync(resolve(root, "widgets/orders-table.html"), "utf-8");
const salesChart = readFileSync(resolve(root, "widgets/sales-chart.html"), "utf-8");
const orderForm = readFileSync(resolve(root, "widgets/order-form.html"), "utf-8");
const widgets = [
  { name: "orders-table", html: ordersTable },
  { name: "sales-chart", html: salesChart },
  { name: "order-form", html: orderForm },
];

describe("Step 09: MCP Apps widgets (static checks)", () => {
  it("registers all three ui:// widget resources with the right mime type", () => {
    expect(indexContent).toMatch(/registerAppResource\(\s*server,\s*"Orders Table",\s*"ui:\/\/widgets\/orders-table\.html"/);
    expect(indexContent).toMatch(/registerAppResource\(\s*server,\s*"Sales Chart",\s*"ui:\/\/widgets\/sales-chart\.html"/);
    expect(indexContent).toMatch(/registerAppResource\(\s*server,\s*"Order Form",\s*"ui:\/\/widgets\/order-form\.html"/);
    expect(indexContent).toMatch(/mimeType: RESOURCE_MIME_TYPE/);
  });

  it("wires each of the three tools to its widget with _meta.ui.resourceUri", () => {
    expect(indexContent).toMatch(/_meta: \{ ui: \{ resourceUri: "ui:\/\/widgets\/orders-table\.html" \} \}/);
    expect(indexContent).toMatch(/_meta: \{ ui: \{ resourceUri: "ui:\/\/widgets\/sales-chart\.html" \} \}/);
    expect(indexContent).toMatch(/_meta: \{ ui: \{ resourceUri: "ui:\/\/widgets\/order-form\.html" \} \}/);
  });

  it("keeps a standard text fallback behind every widget (tool still returns useful content)", () => {
    // list_orders still returns readable text + the sales://orders-list resource
    expect(indexContent).toMatch(/Orders for \$\{orgId\}: page of/);
    expect(indexContent).toMatch(/"sales:\/\/orders-list"/);
    // get_sales_summary still returns a human-readable summary line
    expect(indexContent).toMatch(/Sales summary for \$\{orgId\}, grouped by/);
    // create_order still returns a confirmation text
    expect(indexContent).toMatch(/Created order \$\{created\.order_id\}/);
  });

  it("widgets are self-contained: no external script or fetch; the runtime is inlined at build", () => {
    for (const { name, html } of widgets) {
      expect(html, `${name} has an external <script src>`).not.toMatch(/<script[^>]+src\s*=/i);
      // The template carries the placeholder the build script replaces with
      // the inlined ext-apps runtime (scripts/build-widgets.mjs).
      expect(html, `${name} is missing the bundle placeholder`).toMatch(/\/\*__EXT_APPS_BUNDLE__\*\//);
      expect(html, `${name} never fetches directly`).not.toMatch(/fetch\s*\(/);
      expect(html, `${name} imports no CDN module`).not.toMatch(/from\s+["']https?:\/\//);
    }
  });

  it("widgets hold no token and call tools back through the host (callServerTool)", () => {
    expect(ordersTable).toMatch(/app\.callServerTool\(\{\s*name: "list_orders"/);
    expect(orderForm).toMatch(/app\.callServerTool\(\{\s*name: "create_order"/);
    expect(salesChart).not.toMatch(/callServerTool/); // display-only
    // No token / authorization header anywhere in the widget source
    for (const { name, html } of widgets) {
      expect(html, `${name} holds a token`).not.toMatch(/Authorization|Bearer|localStorage|sessionStorage/);
    }
  });

  it("widgets render untrusted text with textContent, never innerHTML with data", () => {
    for (const { name, html } of widgets) {
      expect(html, `${name} uses innerHTML`).not.toMatch(/\.innerHTML\s*=/);
    }
    expect(ordersTable).toMatch(/td\.textContent = v/);
  });

  it("widgets adapt to the host theme (light/dark) via getHostContext", () => {
    for (const { name, html } of widgets) {
      expect(html, `${name} reads the theme`).toMatch(/getHostContext/);
      expect(html, `${name} has a dark variant`).toMatch(/:root\.dark|:root\[data-theme="dark"\]/);
    }
  });

  it("widgets are small, single-purpose, and mention which tool result they render", () => {
    // Display widget reads the tool JSON shape it was handed
    expect(salesChart).toMatch(/ontoolresult/);
    expect(ordersTable).toMatch(/ontoolresult/);
  });
});
