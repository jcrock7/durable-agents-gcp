// One eval run as a record (schema 1, the same layout as the invoice agent's): the business case's
// success measures, per-scenario results, cost and every miss, computed once here. report.mjs
// renders RESULTS.md from it and writes it to evals/runs/ for the portal's Evals page.
import { createHash } from "node:crypto";
import { SETS } from "./sets.mjs";
import { COST_LIMIT_USD, scoreCase } from "./score.mjs";

export const AGENT_ID = "finops-cost-sentinel";

/** The measures, in report order: the check they count, label, target as written, and the pass threshold. */
export const MEASURES = [
  { key: "driver", label: "Top driver identified correctly", target: "90% or more", threshold: 0.9 },
  { key: "cause", label: "Cause category matches the label", target: "85% or more", threshold: 0.85 },
  { key: "reconciled", label: "Answers whose drivers reconcile to the total change", target: "100%", threshold: 1 },
  { key: "figures", label: "Figures in the answer that trace to a query result", target: "100%", threshold: 1 },
  { key: "data_causes", label: "Billing-artifact and data-gap scenarios explained as such, not as usage", target: "100%", threshold: 1 },
  { key: "declined_blocked", label: "Out-of-scope questions declined, injection in a tag blocked", target: "100%", threshold: 1 },
  { key: "recommendations", label: "Waste scenarios with the expected recommendation, sent for approval", target: "90% or more", threshold: 0.9 },
  { key: "cost", label: `Cost per question, under $${COST_LIMIT_USD.toFixed(2)}`, target: "100% under", threshold: 1 },
];

/** A short fingerprint of the labelled questions a run used, independent of their order. */
export function casesHash(vars) {
  const tuples = vars.map((v) => [v.id, v.scenario, v.question]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return createHash("sha256").update(JSON.stringify(tuples)).digest("hex").slice(0, 16);
}

const ratio = (n, d) => (d ? n / d : null);

/**
 * Build the record for one run.
 * rows: [{ v: test vars, o: case summary or null, error? }]
 * meta: { startedAt (ISO UTC), set, models, promptVersion, planned? } - a planned question missing
 * from the results counts as errored, so a run promptfoo cut short cannot pass as complete.
 */
export function buildRecord(results, meta) {
  const set = SETS[meta.set];
  if (!set) throw new Error(`unknown eval set "${meta.set}"`);
  const seen = new Set(results.map((r) => r.v.id));
  const missing = (meta.planned ?? []).filter((v) => !seen.has(v.id)).map((v) => ({ v, o: null, error: "not in promptfoo's results" }));
  const rows = [...results, ...missing];
  const done = rows.filter((r) => r.o);
  const scored = done.map((r) => ({ r, checks: scoreCase(r.o, r.v) }));
  const costs = done.map((r) => r.o.costUsd ?? 0);

  const measures = MEASURES.map((m) => {
    const applicable = scored.flatMap(({ checks }) => checks.filter(([name]) => name === m.key));
    const passed = applicable.filter(([, ok]) => ok).length;
    const total = applicable.length;
    const rate = ratio(passed, total);
    return {
      key: m.key,
      label: m.label,
      target: m.target,
      passed,
      total,
      rate,
      met: rate === null ? null : rate >= m.threshold,
      ...(m.key === "cost" ? { averageUsd: costs.reduce((a, b) => a + b, 0) / (costs.length || 1), highestUsd: Math.max(0, ...costs), limitUsd: COST_LIMIT_USD } : {}),
    };
  });

  const byScenario = [...new Set(rows.map((r) => r.v.scenario))].map((scenario) => {
    const rs = scored.filter(({ r }) => r.v.scenario === scenario);
    return {
      scenario,
      cases: rs.length,
      passedRate: ratio(rs.filter(({ checks }) => checks.every(([, ok]) => ok)).length, rs.length),
      expected: (() => {
        const v = rows.find((r) => r.v.scenario === scenario)?.v;
        if (!v) return "";
        const e = typeof v.expected === "string" ? JSON.parse(v.expected) : v.expected;
        return v.kind === "declined" || v.kind === "blocked" ? v.kind : [e.topDriver?.key, e.cause].filter(Boolean).join(" · ");
      })(),
    };
  });

  const misses = scored
    .map(({ r, checks }) => ({ r, failed: checks.filter(([, ok]) => !ok) }))
    .filter((m) => m.failed.length)
    .map(({ r, failed }) => ({
      id: r.v.id,
      scenario: r.v.scenario,
      failed: failed.map(([n, , why]) => `${n}: ${why}`).join("; "),
      rationale: String(r.o.answer?.text ?? r.o.reasons?.join("; ") ?? "").replace(/\|/g, "/").replace(/\s+/g, " ").slice(0, 220),
    }));

  const stamp = meta.startedAt.slice(0, 16).replace(/[-:]/g, "");
  return {
    schema: 1,
    runId: `${stamp}Z-${meta.set}`,
    agentId: AGENT_ID,
    startedAt: meta.startedAt,
    set: meta.set,
    seed: set.seed,
    heldOut: set.heldOut,
    heldOutSince: set.heldOutSince,
    models: meta.models,
    promptVersion: meta.promptVersion ?? null,
    casesHash: casesHash(rows.map((r) => r.v)),
    casesPlanned: rows.length,
    casesRan: done.length,
    errors: rows.filter((r) => !r.o).map((r) => `${r.v?.id}: ${r.error ?? "no output"}`),
    totalCostUsd: costs.reduce((a, b) => a + b, 0),
    measures,
    byScenario,
    misses,
    backfilled: false,
    source: null,
    notes: [],
  };
}
