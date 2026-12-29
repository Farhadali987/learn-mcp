---
name: monthly-sales-review
description: Prepare the company's monthly sales review: pull the numbers with the sales tools, pick the right widgets, and write a short narrative with recommendations. Use when the user asks for a sales review, a month-in-review, "how did we do this month", or similar.
version: 1.2.0
disable-model-invocation: false
---

# Monthly sales review

Prepare a review of this month's sales for the signed-in company. The tools are
scoped to that company already — never ask the user for a company id, and never
let one appear in a result.

## Steps

1. **Numbers come from tools, not from your own arithmetic.** Call
   `get_sales_summary` with `group_by: "month"` for the trend, and once more
   with `group_by: "product"` for the leaders. If the user also wants the
   recent activity, call `list_orders` for the current month. Add or average
   only totals a tool returned; never sum rows by hand.

2. **Show, don't dump.** In a host that renders UI, the `get_sales_summary`
   result already opens the sales-chart widget and `list_orders` opens the
   orders-table widget: say you are showing the chart/table, and do NOT paste
   the same JSON back into the chat. If the client is text-only, summarise the
   same numbers in two or three lines instead.

3. **Write the narrative in three short sections**, in this order:

   - **Trend** — how the current month compares with the previous months the
     tool returned. One or two sentences.
   - **Leaders** — the top two or three products (or customers, if the user
     asked for it) by revenue.
   - **Watch list** — anything worth a decision: a product losing revenue,
     a month well under the company's monthly target, or a customer that has
     gone quiet. End each item with one concrete next action.

4. **Ground every claim.** If a number or a recommendation is not in a tool
   result you just received, drop it. If the data is thin (one month, few
   rows), say so instead of inventing a trend.

## Format

- Headings: `Trend`, `Leaders`, `Watch list` — in that order, nothing else.
- At most about fifteen lines of prose. Numbers exactly as the tools returned
  them (the tools' currency comes from the company's settings).
- No tables in the prose: the chart and table widgets already show the data.

## Example

See `references/example-report.md` for a filled-in example of the shape and
length of a good review, with two or three products and a short watch list.
