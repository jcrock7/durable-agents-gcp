import { describe, expect, it } from "vitest";
import type { EvalsResponse, RunRecord } from "../src/api.js";
import { actionRate, gapSentence, pct, ranNote, series, setLabel } from "../src/evals.js";

function run(over: Partial<RunRecord> & { action?: number | null }): RunRecord {
  const { action = 92 / 94, ...rest } = over;
  const set = rest.set ?? "tuned";
  const startedAt = rest.startedAt ?? "2026-11-20T00:21:00Z";
  return {
    schema: 1,
    runId: `${startedAt}-${set}-${rest.seed ?? ""}`,
    agentId: "invoice-exception-resolver",
    startedAt,
    set,
    seed: set === "tuned" ? 20931 : 41207,
    heldOut: set !== "tuned",
    heldOutSince: null,
    models: "flash-lite / flash-lite",
    promptVersion: null,
    casesHash: "aaaa",
    casesPlanned: 96,
    casesRan: 96,
    errors: [],
    totalCostUsd: null,
    measures: [{ key: "action", label: "Action", target: "85% or more", passed: null, total: null, rate: action, met: null }],
    byScenario: [],
    misses: [],
    backfilled: false,
    source: null,
    notes: [],
    ...rest,
  };
}
const response = (runs: RunRecord[], comparable: boolean): EvalsResponse => ({
  agentId: "invoice-exception-resolver",
  sets: [],
  runs,
  latest: { tuned: runs.find((r) => r.set === "tuned")?.runId ?? null, heldout: runs.find((r) => r.set === "heldout")?.runId ?? null },
  comparable,
});

describe("pct and setLabel", () => {
  it("formats rates and says when one is missing", () => {
    expect(pct(92 / 94)).toBe("97.9%");
    expect(pct(1)).toBe("100.0%");
    expect(pct(null)).toBe("Not recorded");
  });
  it("names the sets in title case", () => {
    expect(setLabel("tuned")).toBe("Tuned Set");
    expect(setLabel("heldout")).toBe("Held-Out Set");
    expect(setLabel("heldout-41207")).toBe("Heldout 41207");
  });
});

describe("gapSentence", () => {
  it("explains the held-out set before it has run", () => {
    expect(gapSentence(response([run({})], false))).toBe(
      "The held-out set has not been run yet. Its cases come from a different seed and were never used to tune the agent, so its score is the honest one.",
    );
  });
  it("compares the two sets on the same models", () => {
    const e = response([run({ set: "heldout", startedAt: "2026-11-29T10:05:00Z", action: 87 / 93 }), run({})], true);
    expect(gapSentence(e)).toBe("On cases it has never seen, the agent matched the labelled action 93.5% of the time, against 97.9% on the cases it was tuned on.");
  });
  it("says when the models differ", () => {
    const e = response([run({ set: "heldout", startedAt: "2026-11-29T10:05:00Z", action: 87 / 93, models: "pro / pro" }), run({})], false);
    expect(gapSentence(e)).toBe(
      "Held-out: 93.5% on pro / pro. Tuned: 97.9% on flash-lite / flash-lite. The runs used different models, so the figures are not directly comparable.",
    );
  });
});

describe("partial runs", () => {
  it("ranNote says how many cases ran only when some did not", () => {
    expect(ranNote({ casesRan: 96, casesPlanned: 96 })).toBe("");
    expect(ranNote({ casesRan: 20, casesPlanned: 95 })).toBe("only 20 of 95 cases ran");
    expect(ranNote({ casesRan: null, casesPlanned: 96 })).toBe("");
  });
  it("the gap sentence carries the caveat", () => {
    const e = response([run({ set: "heldout", startedAt: "2026-11-29T10:05:00Z", action: 1, casesRan: 20, casesPlanned: 95 }), run({})], true);
    expect(gapSentence(e)).toBe(
      "On cases it has never seen, the agent matched the labelled action 100.0% of the time, against 97.9% on the cases it was tuned on. In the held-out run only 20 of 95 cases ran, so its figure covers those alone.",
    );
  });
});

describe("series", () => {
  it("draws one line per set and seed, oldest first, action rate only", () => {
    const s = series([
      run({ set: "heldout", startedAt: "2026-12-05T00:00:00Z", seed: 50001 }),
      run({ set: "heldout", startedAt: "2026-11-29T10:05:00Z" }),
      run({ startedAt: "2026-11-29T09:00:00Z" }),
      run({ startedAt: "2026-11-20T00:21:00Z", casesHash: null, backfilled: true }),
      run({ startedAt: "2026-11-20", casesHash: null, backfilled: true, action: 74 / 94 }),
    ]);
    expect(s.map((x) => x.key)).toEqual(["tuned:20931", "heldout:41207", "heldout:50001"]);
    const tuned = s[0]!.points;
    expect(tuned.map((p) => p.startedAt)).toEqual(["2026-11-20", "2026-11-20T00:21:00Z", "2026-11-29T09:00:00Z"]);
    expect(tuned.map((p) => p.backfilled)).toEqual([true, true, false]);
    expect(tuned.map((p) => p.casesChanged)).toEqual([false, true, true]);
    expect(tuned[0]!.rate).toBeCloseTo(74 / 94);
  });
  it("leaves out runs with no recorded action rate", () => {
    expect(series([run({ action: null })])).toEqual([]);
  });
  it("keeps identical cases unflagged", () => {
    const pts = series([run({ startedAt: "2026-11-30T00:00:00Z" }), run({})])[0]!.points;
    expect(pts.map((p) => p.casesChanged)).toEqual([false, false]);
  });
});

describe("another agent's runs", () => {
  it("take their headline rate from the agent's own measure", () => {
    const measures = [
      { key: "cause", label: "Cause", target: "85% or more", passed: 11, total: 12, rate: 11 / 12, met: true },
      { key: "driver", label: "Top driver", target: "90% or more", passed: 10, total: 12, rate: 10 / 12, met: false },
    ];
    expect(actionRate(run({ agentId: "finops-cost-sentinel", measures }))).toBeCloseTo(10 / 12);
    expect(actionRate(run({ agentId: "audit-evidence-collector", measures }))).toBeCloseTo(11 / 12);
    expect(actionRate(run({}))).toBeCloseTo(92 / 94);
    expect(actionRate(undefined)).toBeNull();
  });
});
