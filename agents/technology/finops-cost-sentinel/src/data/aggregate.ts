// Reference implementation of the governed breakdown the finops-read tool compare_periods runs in
// SQL. Tests use it to check that each planted scenario shows in the data; evals use it to work
// out expected figures; the M2 checks compare the SQL tool's output against it.
import type { BillData, CostMetric, CostRow, Dimension, Filters, Period } from "./model.js";

export const UNTAGGED = "(untagged)";
export const NONE = "(none)";
export const OTHER = "(other)";

/** The key a cost row has in a dimension. Untagged and empty values get their own key, never dropped. */
export function dimensionKey(row: CostRow, dimension: Dimension): string {
  switch (dimension) {
    case "service":
      return row.serviceName;
    case "service_category":
      return row.serviceCategory;
    case "sub_account":
      return row.subAccountId;
    case "region":
      return row.regionId ?? NONE;
    case "sku":
      return row.skuId;
    case "resource":
      return row.resourceId ?? NONE;
    case "charge_category":
      return row.chargeCategory;
    case "pricing_category":
      return row.pricingCategory ?? NONE;
    case "application":
    case "environment":
    case "team":
      return row.tags?.[dimension] ?? UNTAGGED;
  }
}

export interface CompareInput {
  current: Period;
  comparison?: Period;
  filters?: Filters;
  dimension?: Dimension;
  metric?: CostMetric;
  /** Rows to keep, ranked by the size of their change; the rest become one "(other)" row. Default 8. */
  topN?: number;
}

export interface CompareRow {
  key: string;
  currentCents: number;
  comparisonCents: number;
  deltaCents: number;
}

export interface CompareResult {
  currentTotalCents: number;
  comparisonTotalCents: number;
  deltaCents: number;
  /** Empty without a dimension. With one, the rows always sum to the totals. */
  rows: CompareRow[];
}

const inPeriod = (date: string, p: Period | undefined) => p !== undefined && date >= p.start && date <= p.end;

export function comparePeriods(data: BillData, input: CompareInput): CompareResult {
  const metric = input.metric ?? "EffectiveCost";
  const filters = Object.entries(input.filters ?? {}) as Array<[Dimension, string]>;
  const byKey = new Map<string, CompareRow>();
  let currentTotalCents = 0;
  let comparisonTotalCents = 0;
  for (const row of data.costs) {
    const isCurrent = inPeriod(row.date, input.current);
    const isComparison = inPeriod(row.date, input.comparison);
    if (!isCurrent && !isComparison) continue;
    if (!filters.every(([dimension, value]) => dimensionKey(row, dimension) === value)) continue;
    const amount = metric === "BilledCost" ? row.billedCostCents : row.effectiveCostCents;
    if (isCurrent) currentTotalCents += amount;
    if (isComparison) comparisonTotalCents += amount;
    if (!input.dimension) continue;
    const key = dimensionKey(row, input.dimension);
    const entry = byKey.get(key) ?? { key, currentCents: 0, comparisonCents: 0, deltaCents: 0 };
    if (isCurrent) entry.currentCents += amount;
    if (isComparison) entry.comparisonCents += amount;
    entry.deltaCents = entry.currentCents - entry.comparisonCents;
    byKey.set(key, entry);
  }
  // Ties break on the key in code-point order: the same as the SQL tool's ORDER BY key COLLATE "C".
  const ranked = [...byKey.values()].sort((a, b) => Math.abs(b.deltaCents) - Math.abs(a.deltaCents) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const topN = input.topN ?? 8;
  const rows = ranked.slice(0, topN);
  const rest = ranked.slice(topN);
  if (rest.length > 0) {
    const other = rest.reduce<CompareRow>(
      (acc, r) => ({ key: OTHER, currentCents: acc.currentCents + r.currentCents, comparisonCents: acc.comparisonCents + r.comparisonCents, deltaCents: acc.deltaCents + r.deltaCents }),
      { key: OTHER, currentCents: 0, comparisonCents: 0, deltaCents: 0 },
    );
    rows.push(other);
  }
  return { currentTotalCents, comparisonTotalCents, deltaCents: currentTotalCents - comparisonTotalCents, rows };
}
