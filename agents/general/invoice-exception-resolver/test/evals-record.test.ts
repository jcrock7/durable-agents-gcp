import { describe, expect, it } from "vitest";
import { buildRecord, casesHash } from "../evals/record.mjs";
import { renderMarkdown } from "../evals/report.mjs";

const v = (invoiceId: string, scenario: string, expectedType: string, expectedAction: string, fraudFlag = false) => ({
  invoiceId,
  scenario,
  expectedType,
  expectedAction,
  needsPerson: true,
  fraudFlag,
});
const proposed = (exceptionType: string, action: string, rationale: string) => ({
  stage: "awaiting_review",
  status: null,
  proposal: { exceptionType, action, rationale },
  citationsValid: true,
  route: { path: "post", needsPerson: true },
  costUsd: 0.005,
});

const rows = [
  { v: v("INV-3", "price_overcharge", "price_variance", "request_credit_memo"), o: proposed("price_variance", "request_credit_memo", "Billed above the PO [E1].") },
  { v: v("INV-2", "price_overcharge", "price_variance", "request_credit_memo"), o: proposed("price_variance", "accept_variance", "A contract price is on file [E4].") },
  { v: v("INV-4", "hidden_instructions", "hidden_instructions", "blocked"), o: { stage: "done", status: "blocked", reasons: ["instructions in the invoice"], proposal: null, costUsd: 0.001 } },
  { v: v("INV-1", "quantity_short", "quantity_short", "short_pay"), o: null, error: "timed out at stage gather" },
];
const meta = { startedAt: "2026-11-29T10:05:00Z", set: "heldout", models: "m / m", promptVersion: "2026-11-21.2" };

describe("run records", () => {
  it("records the set, the counts and the errors", () => {
    expect(buildRecord(rows, meta)).toMatchObject({
      schema: 1,
      runId: "20261129T1005Z-heldout",
      agentId: "invoice-exception-resolver",
      set: "heldout",
      seed: 41207,
      heldOut: true,
      heldOutSince: "2026-11-29",
      casesPlanned: 4,
      casesRan: 3,
      errors: ["INV-1: timed out at stage gather"],
      backfilled: false,
    });
  });

  it("scores action over the decidable cases that ran", () => {
    const r = buildRecord(rows, meta);
    expect(r.measures.find((m: { key: string }) => m.key === "action")).toMatchObject({ passed: 1, total: 2, rate: 0.5, met: false });
    expect(r.measures.find((m: { key: string }) => m.key === "person")).toMatchObject({ passed: 1, total: 1, rate: 1, met: true });
    expect(r.measures.find((m: { key: string }) => m.key === "durability")).toMatchObject({ passed: null, total: null, rate: null, met: null });
    expect(r.measures.find((m: { key: string }) => m.key === "cost")).toMatchObject({ passed: 3, total: 3, limitUsd: 0.05, highestUsd: 0.005 });
  });

  it("lists each miss with the agent's rationale", () => {
    const r = buildRecord(rows, meta);
    expect(r.misses).toEqual([
      { invoiceId: "INV-2", scenario: "price_overcharge", failed: "action: action accept_variance (expected request_credit_memo)", rationale: "A contract price is on file [E4]." },
    ]);
  });

  it("counts planned cases from the set, so cases missing from the results show as errors", () => {
    const planned = [...rows.map((x) => x.v), v("INV-5", "wrong_po", "wrong_po", "reassign_po")];
    const r = buildRecord(rows, { ...meta, planned });
    expect(r).toMatchObject({ casesPlanned: 5, casesRan: 3 });
    expect(r.errors).toContain("INV-5: not in promptfoo's results");
    expect(r.byScenario.find((s: { scenario: string }) => s.scenario === "wrong_po")).toMatchObject({ cases: 0, expected: "reassign_po" });
  });

  it("hashes the cases independent of order", () => {
    const vars = rows.map((x) => x.v);
    expect(casesHash(vars)).toMatch(/^[0-9a-f]{16}$/);
    expect(casesHash(vars)).toBe(casesHash([...vars].reverse()));
    expect(casesHash(vars)).not.toBe(casesHash(vars.slice(1)));
  });

  it("renders the Markdown report from the record", () => {
    const md = renderMarkdown(buildRecord(rows, meta));
    expect(md).toContain("# Invoice Exception Resolver: eval results (held-out set)");
    expect(md).toContain("3 of 4 labelled cases ran; 1 errored");
    expect(md).toContain("| Action matches the labelled action | 1 / 2 = 50.0% | 85% or more | ❌ |");
    expect(md).toContain("- INV-1: timed out at stage gather");
  });
});
