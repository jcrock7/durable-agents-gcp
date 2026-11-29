import { describe, expect, it } from "vitest";
import { SETS, currentSet, setLabels } from "../evals/sets.mjs";

type Label = { invoiceId: string; scenario: string };

describe("eval sets", () => {
  it("tuned is seed 20931 with 96 cases", () => {
    expect(SETS.tuned.seed).toBe(20931);
    expect(setLabels("tuned")).toHaveLength(96);
  });

  it("heldout is seed 41207, 95 cases, no demo invoice", () => {
    const l: Label[] = setLabels("heldout");
    expect(SETS.heldout).toMatchObject({ seed: 41207, heldOut: true, heldOutSince: "2026-11-29", frozenAtPrompt: "2026-11-21.2" });
    expect(l).toHaveLength(95);
    expect(l.map((x) => x.invoiceId)).not.toContain("INV-20931");
  });

  it("heldout covers every scenario tuned covers", () => {
    const s = (n: string) => new Set((setLabels(n) as Label[]).map((l) => l.scenario));
    expect(s("heldout")).toEqual(s("tuned"));
  });

  it("EVAL_SET picks the set and rejects unknown names", () => {
    expect(currentSet({}).name).toBe("tuned");
    expect(currentSet({ EVAL_SET: "heldout" }).seed).toBe(41207);
    expect(() => currentSet({ EVAL_SET: "nope" })).toThrow('unknown eval set "nope"');
  });
});
