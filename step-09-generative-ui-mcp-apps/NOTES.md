# Step 09 — Generative UI (MCP Apps) — my notes

> Learner write-up. This file is mine; the step `README.md` belongs to the bootcamp and must not be edited.

## What I built

Three interactive widgets (MCP Apps) on the Step 08 sales server, each served as a
self-contained `ui://` resource and each declared on its tool via `_meta.ui.resourceUri`:

| Tool | Widget | What it does |
|---|---|---|
| `list_orders` | `ui://widgets/orders-table.html` | The page of orders, with a text filter and a "Next page" button that pages through `list_orders` via the host. |
| `get_sales_summary` | `ui://widgets/sales-chart.html` | A labelled bar chart of the summary rows (bar length = revenue). Display-only: no tool calls back. |
| `create_order` | `ui://widgets/order-form.html` | A form (customer + lines) that submits through `create_order` via the host and shows the server's message. |

Every tool keeps its text + structured result, so a client without the apps surface
(e.g. the MCP Inspector, or a host before it renders widgets) still sees the same data.

## How the widgets are built

`widgets/*.html` are templates. `npm run build:widgets` inlines the real
`@modelcontextprotocol/ext-apps` runtime (rewritten to `globalThis.ExtApps`) into each
template and writes `src/widgets/<name>.ts` — the strings the Worker serves. That folder
is build output and is git-ignored; `dev`, `deploy` and `typecheck` all rebuild it first.
The inlined runtime is mandatory: the widget iframe's default CSP blocks CDN scripts.

## Live server

- Worker: `learn-mcp-step-09`
- Guard: only the `list_orders`, `get_sales_summary` and `create_order` tools carry a
  `ui.resourceUri`; the other tools are unchanged from Step 08.

## Tenant isolation

Widgets hold **no token** and make no direct network calls. The host calls the tool
*as the signed-in user*, so `forTenant` + forced RLS + the membership re-check run
exactly as for a chat call — a widget can't see another company's rows, and a member
removed mid-session is refused on the next widget action too. Customer/product names
are rendered with `textContent`, never `innerHTML` (a name like `<img ...>` can't run).

## Hand-steps I did (do not repeat without checking)

- [ ] `npm install` in `step-09-generative-ui-mcp-apps/` (pulls the real `@modelcontextprotocol/ext-apps` bundle)
- [ ] `npm run build:widgets` — expect `src/widgets/*.ts` for all three widgets, no shim warning
- [ ] `npm test` — all suites green (widgets static checks included)
- [ ] `npm run typecheck` — builds widgets first, then `tsc`
- [ ] Created the `step09` Neon branch (from `step08`) and applied migrations; new Hyperdrive configs for `step09_connector` / `step09` (+ dedicated)
- [ ] New D1 (`learn_mcp_step_09_auth`), `.dev.vars` secrets set by hand (never in chat)
- [ ] Deployed (`npm run deploy`), connected the connector in claude.ai **and** ChatGPT (Plugins), ran `list_orders` / `get_sales_summary` / `create_order` and saw the widgets render; confirmed the text fallback in the MCP Inspector
- [ ] Committed in GitHub Desktop, tagged `step-09-done`, pushed

## Reflection (fill in at the end)

- What I learned:
- What was hard, and how I got past it:
- What I will learn next on my own:
