// View logic for the Evals page: formatting and arranging the run records the API serves. No
// figures are computed here beyond picking them out of the records.
import type { EvalsResponse, RunRecord } from "./api.js";

/** A 0..1 rate as "97.9%", or "Not recorded". */
export const pct = (rate: number | null | undefined): string => (rate == null ? "Not recorded" : `${(100 * rate).toFixed(1)}%`);

/** A set's display name, in title case. */
export function setLabel(name: string | undefined): string {
  // An older API sends no set name: say "latest run" rather than fail the page.
  if (!name) return "Latest Run";
  if (name === "tuned") return "Tuned Set";
  if (name === "heldout") return "Held-Out Set";
  return name
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((w) => w[0]!.toUpperCase() + w.slice(1))
    .join(" ");
}

/** The measure each agent's headline rate comes from, as the API's evals.ts picks it; unlisted agents use their first measure. */
const HEADLINE_MEASURE: Record<string, string> = { "invoice-exception-resolver": "action", "finops-cost-sentinel": "driver" };

/** A run's headline rate: the invoice agent's action accuracy, another agent's own headline measure. */
export const actionRate = (r: RunRecord | undefined): number | null => {
  const key = r ? (HEADLINE_MEASURE[r.agentId] ?? r.measures[0]?.key) : undefined;
  return r?.measures.find((m) => m.key === key)?.rate ?? null;
};

/** The latest run of a set, by the API's `latest` map. */
export const latestRun = (e: EvalsResponse, set: string): RunRecord | undefined => {
  const id = e.latest[set];
  return id ? e.runs.find((r) => r.runId === id) : undefined;
};

/** "only 20 of 95 cases ran" when a run did not cover all its planned cases; "" otherwise (or when not recorded). */
export function ranNote(r: { casesRan: number | null; casesPlanned: number }): string {
  return r.casesRan != null && r.casesRan < r.casesPlanned ? `only ${r.casesRan} of ${r.casesPlanned} cases ran` : "";
}

/** One sentence on the gap between the tuned and held-out sets, with a caveat for a partial run. */
export function gapSentence(e: EvalsResponse): string {
  const tuned = latestRun(e, "tuned");
  const heldout = latestRun(e, "heldout");
  if (!heldout) {
    return "The held-out set has not been run yet. Its cases come from a different seed and were never used to tune the agent, so its score is the honest one.";
  }
  const h = pct(actionRate(heldout));
  const t = pct(actionRate(tuned));
  const caveats = [heldout, tuned]
    .filter((r): r is RunRecord => Boolean(r && ranNote(r)))
    .map((r) => ` In the ${r.set === "heldout" ? "held-out" : "tuned"} run ${ranNote(r)}, so its figure covers those alone.`)
    .join("");
  if (e.comparable) {
    return `On cases it has never seen, the agent matched the labelled action ${h} of the time, against ${t} on the cases it was tuned on.${caveats}`;
  }
  return `Held-out: ${h} on ${heldout.models}. Tuned: ${t} on ${tuned?.models ?? "no recorded run"}. The runs used different models, so the figures are not directly comparable.${caveats}`;
}

export interface SeriesPoint {
  runId: string;
  startedAt: string;
  rate: number;
  backfilled: boolean;
  /** The cases differ from the previous point's, or cannot be shown to be the same. */
  casesChanged: boolean;
}
export interface Series {
  key: string;
  set: string;
  label: string;
  points: SeriesPoint[];
}

/** Action accuracy over time: one series per set and seed, oldest first; runs with no action rate are left out. */
export function series(runs: RunRecord[]): Series[] {
  const byKey = new Map<string, Series>();
  const oldestFirst = [...runs].sort((a, b) => (a.startedAt < b.startedAt ? -1 : a.startedAt > b.startedAt ? 1 : 0));
  const prevHash = new Map<string, string | null>();
  for (const r of oldestFirst) {
    const rate = actionRate(r);
    if (rate === null) continue;
    const key = `${r.set}:${r.seed}`;
    let s = byKey.get(key);
    if (!s) {
      s = { key, set: r.set, label: `${setLabel(r.set)}, seed ${r.seed}`, points: [] };
      byKey.set(key, s);
    }
    const hadPrev = prevHash.has(key);
    const prev = prevHash.get(key);
    const same = prev != null && r.casesHash != null && prev === r.casesHash;
    s.points.push({ runId: r.runId, startedAt: r.startedAt, rate, backfilled: r.backfilled, casesChanged: hadPrev && !same });
    prevHash.set(key, r.casesHash);
  }
  const order = (s: Series) => (s.set === "tuned" ? 0 : 1);
  return [...byKey.values()].sort((a, b) => order(a) - order(b) || (a.points[0]!.startedAt < b.points[0]!.startedAt ? -1 : 1));
}
