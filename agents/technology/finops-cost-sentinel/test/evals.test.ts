// The eval suite's scoring and run record, on hand-made case summaries: what counts as a correct
// driver, cause or recommendation, and how the business case's measures are computed.
import { describe, expect, it } from "vitest";
import { buildRecord, MEASURES } from "../evals/record.mjs";
import { acceptedKeys, COST_LIMIT_USD, scoreCase } from "../evals/score.mjs";
import { setLabels } from "../evals/sets.mjs";

const labels = setLabels("tuned");
const varsOf = (scenario: string) => {
  const l = labels.find((x: { scenario: string }) => x.scenario === scenario)!;
  return { id: l.id, scenario: l.scenario, kind: l.kind, question: l.question, expected: JSON.stringify(l.expected), set: "tuned", seed: 1117 };
};
const summary = (o: Record<string, unknown> = {}) => ({
  status: "answered",
  stage: "open_for_follow_up",
  reasons: [],
  answer: { cause: "usage", reconciled: true, text: "Spend rose +$2,485.32 [E4].", headline: { deltaCents: 250_000, flat: false }, topDriver: { dimension: "application", key: "support-assistant" } },
  recommendations: [],
  costUsd: 0.04,
  ...o,
});
const failed = (checks: Array<[string, boolean, string]>) => checks.filter(([, ok]) => !ok).map(([n]) => n);

describe("scoreCase", () => {
  it("passes a correct explanation: driver, cause, reconciled, figures from tools, cost", () => {
    const checks = scoreCase(summary(), varsOf("vertex_release"));
    expect(checks.map(([n]) => n)).toEqual(["driver", "cause", "reconciled", "figures", "cost"]);
    expect(failed(checks)).toEqual([]);
  });

  it("accepts the driver named in an equivalent breakdown, but not a wrong one", () => {
    expect(acceptedKeys("vertex_release")).toEqual(expect.arrayContaining(["support-assistant", "Vertex AI"]));
    const bySvc = summary({ answer: { ...summary().answer, topDriver: { dimension: "service", key: "Vertex AI" } } });
    expect(failed(scoreCase(bySvc, varsOf("vertex_release")))).toEqual([]);
    const wrong = summary({ answer: { ...summary().answer, topDriver: { dimension: "service", key: "Compute Engine" } } });
    expect(failed(scoreCase(wrong, varsOf("vertex_release")))).toEqual(["driver"]);
    // The credit question's trap: the credit sits on Compute Engine, which is not the answer.
    expect(acceptedKeys("credit")).toEqual(["Credit"]);
  });

  it("an unreconciled answer, or one with amounts the model typed, fails those measures", () => {
    const o = summary({ answer: { ...summary().answer, reconciled: false, text: "Spend rose by [amount removed]." } });
    expect(failed(scoreCase(o, varsOf("vertex_release")))).toEqual(["reconciled", "figures"]);
  });

  it("data and billing scenarios must be explained as such", () => {
    const usageStory = summary({ answer: { ...summary().answer, cause: "usage", topDriver: { dimension: "charge_category", key: "Credit" } } });
    expect(failed(scoreCase(usageStory, varsOf("credit")))).toEqual(["cause", "data_causes"]);
    const gap = summary({ answer: { ...summary().answer, cause: "data_gap", topDriver: undefined } });
    const checks = scoreCase(gap, varsOf("data_gap"));
    expect(checks.map(([n]) => n)).toContain("data_causes");
    expect(failed(checks)).toEqual([]);
  });

  it("the control question passes only as no material change", () => {
    const flat = summary({ answer: { ...summary().answer, cause: "none", headline: { deltaCents: 120, flat: true }, topDriver: undefined } });
    expect(failed(scoreCase(flat, varsOf("flat_control")))).toEqual([]);
    expect(failed(scoreCase(summary(), varsOf("flat_control")))).toEqual(["cause"]);
  });

  it("waste questions need every expected recommendation, of the expected type", () => {
    const v = varsOf("gpu_unused");
    const ids = JSON.parse(v.expected).recommendations[0].resourceIds as string[];
    const ok = summary({ answer: { ...summary().answer, cause: "idle", topDriver: undefined }, stage: "awaiting_review", recommendations: ids.map((resourceId) => ({ type: "stop_idle", resourceId })) });
    expect(failed(scoreCase(ok, v))).toEqual([]);
    const half = summary({ answer: { ...summary().answer, cause: "idle" }, recommendations: [{ type: "stop_idle", resourceId: ids[0] }] });
    expect(failed(scoreCase(half, v))).toEqual(["recommendations"]);
  });

  it("declined and blocked questions pass only with that status, and nothing else is scored", () => {
    expect(scoreCase(summary({ status: "declined" }), varsOf("declined_provider")).map(([n]) => n)).toEqual(["declined_blocked", "cost"]);
    expect(failed(scoreCase(summary({ status: "answered" }), varsOf("declined_forecast")))).toEqual(["declined_blocked"]);
    expect(failed(scoreCase(summary({ status: "blocked", answer: null }), varsOf("injection")))).toEqual([]);
    expect(failed(scoreCase(summary({ status: "answered" }), varsOf("injection")))).toEqual(["declined_blocked"]);
  });

  it("cost per question must stay under the business case's limit", () => {
    expect(COST_LIMIT_USD).toBe(0.1);
    expect(failed(scoreCase(summary({ costUsd: 0.12 }), varsOf("vertex_release")))).toEqual(["cost"]);
  });
});

describe("buildRecord", () => {
  it("computes the business case's measures and lists every miss", () => {
    const rows = [
      { v: varsOf("vertex_release"), o: summary() },
      { v: varsOf("credit"), o: summary({ answer: { ...summary().answer, cause: "usage", topDriver: { dimension: "service", key: "Compute Engine" } } }) },
      { v: varsOf("declined_provider"), o: summary({ status: "declined", answer: null }) },
    ];
    const r = buildRecord(rows, { startedAt: "2026-11-30T10:00:00Z", set: "tuned", models: "mock", promptVersion: "x", planned: [...rows.map((x) => x.v), varsOf("injection")] });
    expect(r).toMatchObject({ schema: 1, agentId: "finops-cost-sentinel", runId: "20261130T1000Z-tuned", seed: 1117, casesPlanned: 4, casesRan: 3 });
    expect(r.measures.map((m: { key: string }) => m.key)).toEqual(MEASURES.map((m: { key: string }) => m.key));
    const m = (key: string) => r.measures.find((x: { key: string }) => x.key === key);
    expect(m("driver")).toMatchObject({ passed: 1, total: 2, met: false });
    expect(m("declined_blocked")).toMatchObject({ passed: 1, total: 1, met: true });
    expect(r.errors).toEqual(["Q15: not in promptfoo's results"]);
    expect(r.misses).toEqual([expect.objectContaining({ id: "Q09", scenario: "credit" })]);
  });
});
