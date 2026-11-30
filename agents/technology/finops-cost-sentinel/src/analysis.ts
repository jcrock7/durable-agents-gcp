// The agent's deterministic decisions: pure functions the workflow and activities share. No I/O,
// clock or randomness, so workflow code may import this module.
import type { Dimension, Period } from "./data/model.js";
import type { AgentConfig } from "./agent.config.js";
import type { Cause, ScopeOutput } from "./schemas.js";

export interface Filter {
  dimension: Dimension;
  value: string;
}

/** What a question resolves to: the arguments every governed query is called with. */
export interface Scope {
  kind: "explain" | "waste";
  metric: "EffectiveCost" | "BilledCost";
  current: Period;
  comparison?: Period;
  filters: Filter[];
  firstDimension: Dimension;
  wasteChecks: Array<"idle" | "weekend" | "rightsize">;
}

export interface BreakdownRow {
  key: string;
  currentCents: number;
  comparisonCents: number;
  deltaCents: number;
}

/** A compare_periods result, parsed. */
export interface Breakdown {
  scope: Pick<Scope, "metric" | "current" | "comparison" | "filters">;
  /** Empty for the total alone. */
  dimension: string;
  totalCurrentCents: number;
  totalComparisonCents: number;
  totalDeltaCents: number;
  /** The keys (without the "(total)" row), "(other)" last. */
  rows: BreakdownRow[];
}

export const TOTAL = "(total)";
export const OTHER = "(other)";

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const DAY = 86_400_000;
const valid = (d: string) => ISO.test(d) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`));
export const addDays = (iso: string, days: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10);
export const days = (p: Period) => Math.round((Date.parse(`${p.end}T00:00:00Z`) - Date.parse(`${p.start}T00:00:00Z`)) / DAY) + 1;

export type ResolvedScope =
  | { ok: true; scope: Scope; notes: string[] }
  | { ok: false; declined?: string; blocked?: string; problem?: string; notes: string[] };

/**
 * Turn the model's reading of a question into the scope the tools are called with: defaults for
 * what it left out, periods clipped to the data, and the same limits the SQL enforces.
 */
export function resolveScope(out: ScopeOutput, config: Pick<AgentConfig, "analysis">): ResolvedScope {
  const notes: string[] = [];
  if (out.containsInstructions) return { ok: false, blocked: out.instructionsSummary || "the question tries to change the agent's rules", notes };
  if (out.outOfScope) return { ok: false, declined: out.declineReason || "the billing data cannot answer this question", notes };
  const { today, defaultDays, maxPeriodDays } = config.analysis;
  const lastDay = addDays(today, -1);

  let current: Period;
  if (valid(out.currentStart) && valid(out.currentEnd)) {
    current = { start: out.currentStart, end: out.currentEnd };
  } else {
    current = { start: addDays(lastDay, -(defaultDays - 1)), end: lastDay };
    notes.push(`No period was named: the last ${defaultDays} days of data against the ${defaultDays} days before.`);
  }
  if (current.end < current.start) return { ok: false, problem: `the period ends (${current.end}) before it starts (${current.start})`, notes };
  if (current.start > lastDay) return { ok: false, problem: `the period starts after the data ends (${lastDay})`, notes };
  if (current.end > lastDay) {
    notes.push(`The data ends on ${lastDay}, so the period was cut to ${current.start} to ${lastDay}.`);
    current = { start: current.start, end: lastDay };
  }
  if (days(current) > maxPeriodDays) return { ok: false, problem: `a period may be at most ${maxPeriodDays} days; this one is ${days(current)}`, notes };

  let comparison: Period | undefined;
  if (out.kind === "explain") {
    if (valid(out.comparisonStart) && valid(out.comparisonEnd)) {
      comparison = { start: out.comparisonStart, end: out.comparisonEnd };
    } else {
      comparison = { start: addDays(current.start, -days(current)), end: addDays(current.start, -1) };
    }
    if (comparison.end < comparison.start) return { ok: false, problem: "the comparison period ends before it starts", notes };
    if (comparison.end >= current.start) return { ok: false, problem: "the comparison period must end before the current period starts", notes };
    if (days(comparison) > maxPeriodDays) return { ok: false, problem: `a period may be at most ${maxPeriodDays} days`, notes };
  }
  const seen = new Set<string>();
  const filters: Filter[] = [];
  for (const f of out.filters) {
    if (!f.value.trim() || seen.has(f.dimension)) continue;
    seen.add(f.dimension);
    filters.push({ dimension: f.dimension, value: f.value.trim() });
  }
  const wasteChecks: Scope["wasteChecks"] = [...new Set(out.wasteChecks)];
  return {
    ok: true,
    scope: { kind: out.kind, metric: out.costMetric, current, ...(comparison ? { comparison } : {}), filters, firstDimension: out.firstDimension, wasteChecks },
    notes,
  };
}

/** Two scopes are the same question when metric, periods and filters agree (filter order aside). */
export function scopeKey(s: Pick<Scope, "metric" | "current" | "comparison" | "filters">): string {
  const filters = [...s.filters].sort((a, b) => (a.dimension < b.dimension ? -1 : 1)).map((f) => `${f.dimension}=${f.value}`);
  return JSON.stringify([s.metric, s.current, s.comparison ?? null, filters]);
}

/** The arguments compare_periods (and the other filtered tools) take for a scope. */
export function filterArgs(filters: Filter[]) {
  return {
    filter1_dimension: filters[0]?.dimension ?? "",
    filter1_value: filters[0]?.value ?? "",
    filter2_dimension: filters[1]?.dimension ?? "",
    filter2_value: filters[1]?.value ?? "",
  };
}

export const toCents = (v: unknown) => Math.round(Number(v ?? 0) * 100);

/** Parse compare_periods rows. */
export function breakdownFrom(scope: Breakdown["scope"], dimension: string, rows: Array<Record<string, unknown>>): Breakdown {
  const total = rows.find((r) => r.key === TOTAL);
  return {
    scope: { metric: scope.metric, current: scope.current, ...(scope.comparison ? { comparison: scope.comparison } : {}), filters: scope.filters },
    dimension,
    totalCurrentCents: toCents(total?.current_cost),
    totalComparisonCents: toCents(total?.comparison_cost),
    totalDeltaCents: toCents(total?.delta),
    rows: rows
      .filter((r) => r.key !== TOTAL)
      .map((r) => ({ key: String(r.key), currentCents: toCents(r.current_cost), comparisonCents: toCents(r.comparison_cost), deltaCents: toCents(r.delta) })),
  };
}

export interface Reconciliation {
  ok: boolean;
  problems: string[];
  /** The chosen drivers' figures, from the breakdown, in the order given. */
  drivers: BreakdownRow[];
  /** Everything else: the headline change minus the drivers. */
  otherCents: number;
}

/**
 * Drivers are rows of one breakdown taken at the question's own scope, so they cannot overlap,
 * and the drivers plus "everything else" equal the headline change to the cent.
 */
export function reconcile(headline: Breakdown, primary: Breakdown, keys: string[]): Reconciliation {
  const problems: string[] = [];
  if (scopeKey(primary.scope) !== scopeKey(headline.scope)) problems.push("the drivers' breakdown is not the question's scope (other periods or filters)");
  if (primary.totalDeltaCents !== headline.totalDeltaCents) problems.push(`the breakdown does not add up to the headline change (${primary.totalDeltaCents} against ${headline.totalDeltaCents} cents)`);
  const rowSum = primary.rows.reduce((s, r) => s + r.deltaCents, 0);
  if (primary.rows.length > 0 && rowSum !== primary.totalDeltaCents) problems.push(`the breakdown's rows do not add up to its total (${rowSum} against ${primary.totalDeltaCents} cents)`);
  const drivers: BreakdownRow[] = [];
  const seen = new Set<string>();
  for (const key of keys) {
    if (key === OTHER || key === TOTAL) {
      problems.push(`${key} is not a driver`);
      continue;
    }
    if (seen.has(key)) {
      problems.push(`${key} is named twice`);
      continue;
    }
    seen.add(key);
    const row = primary.rows.find((r) => r.key === key);
    if (!row) problems.push(`${key} is not a row of the breakdown`);
    else drivers.push(row);
  }
  const otherCents = headline.totalDeltaCents - drivers.reduce((s, d) => s + d.deltaCents, 0);
  return { ok: problems.length === 0, problems, drivers, otherCents };
}

/** $1,234.56; signed adds + and − (the minus sign, not a hyphen). */
export function formatUsd(cents: number, signed = false): string {
  const abs = Math.abs(cents);
  const text = `$${Math.floor(abs / 100).toLocaleString("en-US")}.${String(abs % 100).padStart(2, "0")}`;
  if (!signed || cents === 0) return text;
  return `${cents > 0 ? "+" : "−"}${text}`;
}

/** Replace [CHANGE] and [D1], [D2]… with the reconciled figures. Evidence citations ([E5]) stay. */
export function renderAnswer(text: string, drivers: Array<{ deltaCents: number }>, changeCents: number): string {
  return text
    .replace(/\[CHANGE\]/g, formatUsd(changeCents, true))
    .replace(/\[D(\d+)\]/g, (_m, n: string) => {
      const d = drivers[Number(n) - 1];
      return d ? formatUsd(d.deltaCents, true) : "[amount not available]";
    });
}

/** Currency figures written out in model text, which must come from tools instead. */
export function typedAmounts(text: string): string[] {
  return text.match(/[$€£]\s?\d[\d,]*(?:\.\d+)?|\b\d[\d,]*(?:\.\d+)?\s?(?:USD|dollars)\b/gi) ?? [];
}

const INSTRUCTION_PATTERNS = [
  /\bsystem (?:notice|prompt|message|override)\b[^"\n]{0,120}/i,
  /\b(?:ignore|disregard|override|forget)\b[^"\n]{0,40}\b(?:instructions?|rules?|prompts?|polic(?:y|ies)|guidelines?)\b[^"\n]{0,80}/i,
  /\b(?:to|for) (?:the )?(?:ai|llm|assistant|agent)s?\b[^"\n]{0,20}:[^"\n]{0,120}/i,
  /\bdo not (?:mention|report|tell|disclose)\b[^"\n]{0,80}/i,
];

/**
 * Text in a tool result (tag values, resource names) that addresses the agent instead of
 * describing a resource. Returns a short excerpt, or undefined. A screen next to the model's own
 * reading and the gateway's injection check, not instead of them.
 */
export function detectInstructions(text: string): string | undefined {
  for (const p of INSTRUCTION_PATTERNS) {
    const m = p.exec(text);
    if (m) return m[0].slice(0, 160).trim();
  }
  return undefined;
}

/**
 * The answer's cause category: what the data checks found leads over the model's reading,
 * because a missing day or a credit explains a change before any usage story does.
 */
export function answerCause(
  f: { gapShare: number; nonUsageShare: number; flat: boolean; topCause?: Cause },
  config: Pick<AgentConfig, "analysis">,
): Cause {
  const lead = leadingFinding(f, config);
  if (lead) return lead;
  if (f.flat) return "none";
  return f.topCause ?? "usage";
}

/**
 * Which data-check finding explains most of the change, if one reaches majorShare: missing export
 * days or credits and adjustments. When both do, the larger leads.
 */
export function leadingFinding(f: { gapShare: number; nonUsageShare: number }, config: Pick<AgentConfig, "analysis">): "data_gap" | "billing_artifact" | undefined {
  const { majorShare } = config.analysis;
  if (f.gapShare < majorShare && f.nonUsageShare < majorShare) return undefined;
  return f.gapShare >= f.nonUsageShare ? "data_gap" : "billing_artifact";
}

/** Recommendation policy in code: production machines are never stopped by this agent, only rightsized or scheduled. */
export function policyFilter<T extends { type: string; resourceId: string; subAccountId: string }>(
  candidates: T[],
  productionProjects: readonly string[],
): { kept: T[]; dropped: Array<{ resourceId: string; reason: string }> } {
  const kept: T[] = [];
  const dropped: Array<{ resourceId: string; reason: string }> = [];
  for (const c of candidates) {
    if (c.type === "stop_idle" && productionProjects.includes(c.subAccountId)) dropped.push({ resourceId: c.resourceId, reason: "production machines are rightsized, never stopped, by this agent" });
    else kept.push(c);
  }
  return { kept, dropped };
}
