// View logic for the Evals page: formatting and arranging the run records the API serves. No
// figures are computed here beyond picking them out of the records.
import type { EvalsResponse, RunRecord } from "./api.js";

/** A 0..1 rate as "97.9%", or "Not recorded". */
export const pct = (rate: number | null | undefined): string => (rate == null ? "Not recorded" : `${(100 * rate).toFixed(1)}%`);

/** A set's display name, in title case. */
export function setLabel(name: string): string {
  if (name === "tuned") return "Tuned Set";
  if (name === "heldout") return "Held-Out Set";
  return name
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((w) => w[0]!.toUpperCase() + w.slice(1))
    .join(" ");
}

export const actionRate = (r: RunRecord | undefined): number | null => r?.measures.find((m) => m.key === "action")?.rate ?? null;

/** The latest run of a set, by the API's `latest` map. */
export const latestRun = (e: EvalsResponse, set: string): RunRecord | undefined => {
  const id = e.latest[set];
  return id ? e.runs.find((r) => r.runId === id) : undefined;
};

/** One sentence on the gap between the tuned and held-out sets. */
export function gapSentence(e: EvalsResponse): string {
  const tuned = latestRun(e, "tuned");
  const heldout = latestRun(e, "heldout");
  if (!heldout) {
    return "The held-out set has not been run yet. Its cases come from a different seed and were never used to tune the agent, so its score is the honest one.";
  }
  const h = pct(actionRate(heldout));
  const t = pct(actionRate(tuned));
  if (e.comparable) {
    return `On cases it has never seen, the agent matched the labelled action ${h} of the time, against ${t} on the cases it was tuned on.`;
  }
  return `Held-out: ${h} on ${heldout.models}. Tuned: ${t} on ${tuned?.models ?? "no recorded run"}. The runs used different models, so the figures are not directly comparable.`;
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
