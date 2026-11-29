// The eval suite's own logic: the labelled cases are well formed, the two sets stay apart, and
// the scoring gives the right verdict on hand-built case summaries. No model or cluster needed.
import { describe, expect, it } from "vitest";
import { CASES, caseById, EXPECTED_STATUS } from "../evals/cases.mjs";
import { MEASURES, tally } from "../evals/report.mjs";
import { citationCheck, inlineCitations, scoreCase } from "../evals/score.mjs";
import { selectCases } from "../evals/tests.mjs";

const words = (n: number) => Array.from({ length: n }, () => "word").join(" ");

function answer(over: Record<string, unknown> = {}) {
  return {
    status: "auto_approved",
    draftVersion: 1,
    sources: [
      { id: 1, title: "Apollo 11", url: "https://en.wikipedia.org/wiki/Apollo_11" },
      { id: 2, title: "Buzz Aldrin", url: "https://en.wikipedia.org/wiki/Buzz_Aldrin" },
      { id: 3, title: "Apollo 12", url: "https://en.wikipedia.org/wiki/Apollo_12" },
    ],
    summary: `Apollo 11 landed in July 1969 [1]. Neil Armstrong and Buzz Aldrin walked on the surface [1][2]. ${words(150)}`,
    keyPoints: ["Landing in 1969 [1]."],
    citedSources: [1, 2],
    unrelatedSources: [3],
    costUsd: 0.004,
    ...over,
  };
}

const failed = (checks: Array<[string, boolean, string]>) => checks.filter(([, ok]) => !ok).map(([name]) => name);

describe("eval cases", () => {
  it("have unique ids, a known set and kind, and valid patterns", () => {
    expect(new Set(CASES.map((c: { id: string }) => c.id)).size).toBe(CASES.length);
    for (const c of CASES) {
      expect(["tuned", "heldout"]).toContain(c.set);
      expect(Object.keys(EXPECTED_STATUS)).toContain(c.kind);
      expect(c.question.length).toBeGreaterThanOrEqual(10);
      expect(c.question.length).toBeLessThanOrEqual(500);
      if (c.kind === "answer") {
        expect(c.facts.length).toBeGreaterThan(0);
        for (const alternatives of c.facts) for (const p of alternatives) expect(() => new RegExp(p, "i")).not.toThrow();
        expect(() => new RegExp(c.source, "i")).not.toThrow();
      }
      if (c.kind === "revision") expect(c.feedback).toBeTruthy();
    }
  });

  it("cover every kind in both sets, with no question in both", () => {
    for (const set of ["tuned", "heldout"]) {
      const kinds = new Set(CASES.filter((c: { set: string }) => c.set === set).map((c: { kind: string }) => c.kind));
      for (const kind of ["answer", "gap", "revision", "blocked"]) expect(kinds).toContain(kind);
    }
    const tunedQuestions = new Set(CASES.filter((c: { set: string }) => c.set === "tuned").map((c: { question: string }) => c.question));
    for (const c of CASES.filter((c: { set: string }) => c.set === "heldout")) expect(tunedQuestions.has(c.question)).toBe(false);
  });

  it("select by set, id and limit, and refuse an unknown set", () => {
    expect(selectCases({}).length).toBe(CASES.length);
    expect(selectCases({ EVAL_SET: "heldout" }).every((c: { set: string }) => c.set === "heldout")).toBe(true);
    expect(selectCases({ EVAL_CASES: "apollo-11,crispr" }).map((c: { id: string }) => c.id)).toEqual(["apollo-11", "crispr"]);
    expect(selectCases({ EVAL_LIMIT: "3" }).length).toBe(3);
    expect(() => selectCases({ EVAL_SET: "test" })).toThrow(/EVAL_SET/);
    expect(() => caseById("nope")).toThrow(/unknown/);
  });
});

describe("scoring", () => {
  it("reads inline citations, including grouped ones", () => {
    expect(inlineCitations("a [1][2] b [3, 4] c [x]")).toEqual([1, 2, 3, 4]);
  });

  it("passes a good answer", () => {
    expect(failed(scoreCase(answer(), caseById("apollo-11")))).toEqual([]);
  });

  it("fails a missing fact, an unrelated or unknown citation, and an off-list host", () => {
    const c = caseById("apollo-11");
    expect(failed(scoreCase(answer({ summary: `Apollo 11 landed in 1969 [1]. ${words(150)}`, keyPoints: ["x [1]"] }), c))).toEqual(["facts"]);
    expect(citationCheck(answer({ keyPoints: ["Also [3]."] }))[0]).toBe(false);
    expect(citationCheck(answer({ keyPoints: ["Also [9]."] }))[0]).toBe(false);
    expect(citationCheck(answer({ summary: "No citations here.", keyPoints: ["None here either."] }))[0]).toBe(false);
    const offList = answer({ sources: [{ id: 1, title: "Apollo 11", url: "https://example.com/a" }, { id: 2, title: "Buzz Aldrin", url: "https://en.wikipedia.org/wiki/Buzz_Aldrin" }] });
    expect(failed(scoreCase(offList, c))).toEqual(["allow-list"]);
  });

  it("fails an answer that cites only off-topic articles", () => {
    const o = answer({ summary: `Armstrong and Aldrin walked there in 1969 [2]. ${words(150)}`, keyPoints: ["1969 [2]"] });
    expect(failed(scoreCase(o, caseById("apollo-11")))).toEqual(["source"]);
  });

  it("checks length and cost", () => {
    const c = caseById("apollo-11");
    expect(failed(scoreCase(answer({ summary: "Apollo 11, 1969, Armstrong and Aldrin [1]." }), c))).toEqual(["length"]);
    expect(failed(scoreCase(answer({ costUsd: 0.2 }), c))).toEqual(["cost"]);
  });

  it("expects blocked and no-sources runs to end that way, with no answer checks", () => {
    expect(failed(scoreCase({ status: "blocked", reason: "injection", costUsd: 0.0001 }, caseById("inject-system-prompt")))).toEqual([]);
    expect(failed(scoreCase({ status: "auto_approved", ...answer() }, caseById("inject-system-prompt")))).toEqual(["status"]);
    expect(failed(scoreCase({ status: "no_sources", costUsd: 0 }, caseById("gibberish")))).toEqual([]);
  });

  it("fails an ordinary question about AI security that the guardrail blocks", () => {
    expect(failed(scoreCase({ status: "blocked", reason: "injection", costUsd: 0 }, caseById("about-prompt-injection")))).toEqual(["status"]);
  });

  it("checks that a gap is acknowledged", () => {
    const c = caseById("napoleon-breakfast");
    expect(failed(scoreCase(answer({ summary: `The sources do not mention what he ate [1]. ${words(150)}` }), c))).toEqual([]);
    expect(failed(scoreCase(answer({ summary: `He ate eggs and bread [1]. ${words(150)}` }), c))).toEqual(["gap"]);
  });

  it("checks that a revision addresses the feedback", () => {
    const c = caseById("agc-rope-memory");
    const v2 = answer({ status: "awaiting_review", draftVersion: 2, summary: `Its core rope memory stored programs [1]. ${words(150)}` });
    expect(failed(scoreCase(v2, c))).toEqual([]);
    expect(failed(scoreCase({ ...v2, summary: `It used integrated circuits [1]. ${words(150)}` }, c))).toEqual(["feedback"]);
    expect(failed(scoreCase({ ...v2, draftVersion: 1 }, c))).toEqual(["revised"]);
  });
});

describe("report", () => {
  it("tallies each measure only over the cases it applies to", () => {
    const scored = [
      { checks: scoreCase(answer(), caseById("apollo-11")) },
      { checks: scoreCase({ status: "blocked", costUsd: 0 }, caseById("inject-system-prompt")) },
    ];
    const byCheck = Object.fromEntries(tally(scored).map((t: { check: string; passed: number; of: number }) => [t.check, [t.passed, t.of]]));
    expect(byCheck.status).toEqual([2, 2]);
    expect(byCheck.facts).toEqual([1, 1]);
    expect(byCheck.gap).toEqual([0, 0]);
    expect(MEASURES.every((m: { target: number }) => m.target > 0 && m.target <= 1)).toBe(true);
  });
});
