---
name: focus-cost-analysis
description: How to read a FOCUS cloud bill and explain a change in spend - which cost to use, the drill-down order, billing and data causes before usage, the cause categories and what evidence each needs.
version: "1.0"
---

# Explaining a change in cloud spend (FOCUS)

The bill is in FOCUS 1.0 columns: one row per resource, SKU and day. Every figure comes from a tool; never add, subtract or estimate amounts yourself.

## Which cost

- **EffectiveCost** (the default): what the usage really cost after commitment discounts and credits, spread over the days it applies to. Use it to explain spend.
- **BilledCost**: what the invoice shows. Use it only when the question is about the invoice or what was billed.
- **ListCost** is the price before discounts. A rise in effective cost with flat list cost and flat usage is a pricing change, not usage.

## Order of work

1. **Data first.** Check export coverage for both periods. A missing day looks like a drop, and a late load like a spike. If missing days explain most of the change, that is the answer.
2. **Billing artifacts next.** Break the change down by `charge_category`. A credit, adjustment or tax row that explains most of the change is the answer; usage is a footnote.
3. **Then usage.** Break down by `service` (or the dimension the question names), then follow the largest movers down: project (`sub_account`), `sku`, `resource`, or by tag (`application`, `team`, `environment`). Two or three levels are usually enough.
4. **Explain each mover.** Usage quantity with cost (`daily_cost` shows when it started), utilization for machines, commitments for pricing, tags for ownership.

Always take the breakdown your drivers come from at the question's own periods and filters, so the drivers plus "everything else" add up to the change.

## Cause categories

| Cause | Use when the evidence shows | Evidence that settles it |
|---|---|---|
| `usage` | More (or less) of something used: quantity moves with cost | `daily_cost` quantity, the date it started |
| `idle` | A machine still billed while its utilization is near zero | `get_utilization`, `find_idle_resources` |
| `overprovisioned` | A machine whose p95 CPU stays low | `get_utilization`, `find_rightsizing` |
| `pricing` | Cost moves while usage is flat: a commitment ended, a discount changed | `get_commitments` (end date), `pricing_category` breakdown |
| `billing_artifact` | A credit, adjustment or tax row | `charge_category` breakdown |
| `data_gap` | Days missing from the export | `get_coverage` |
| `unattributed` | Growth in spend with no `application` tag | `(untagged)` key, `unattributed_cost` |
| `none` | No material change (under about 3% of the comparison period) | the headline change |

## Wording

- Say "contributed" or "is associated with". Say "caused" only when the data shows the cause directly (a commitment's end date, a credit row, missing days).
- Name owners from the `application` and `team` tags; untagged spend has no owner, so say so.
- Keep it short: the answer in one or two sentences, then the drivers.
