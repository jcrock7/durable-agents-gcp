// The eval suite's own logic: the two sets stay apart, the cases match the routing rules, and the
// scoring gives the right verdict on hand-built case summaries. No model or cluster needed.
import { readFileSync } from "node:fs";
import { generateItems, SEEDS } from "@agents/mcp-starter";
import { describe, expect, it } from "vitest";
import { agentConfig } from "../dist/agent.config.js";
import { CASES, casesFor, SETS } from "../evals/cases.mjs";
import { evalWorkflowId } from "../evals/provider.mjs";
import { MEASURES, tally } from "../evals/report.mjs";
import { scoreCase } from "../evals/score.mjs";
import { selectCases } from "../evals/tests.mjs";

type Check = [string, boolean, string];
const failed = (checks: Check[]) => checks.filter(([, ok]) => !ok).map(([name]) => name);

const gateCase = { id: "tuned-ITEM-0001", itemId: "ITEM-0001", expectRoute: "gate", expectOutcome: "approved" } as const;
const summary = (over: Record<string, unknown> = {}) => ({
  stage: "awaiting_review",
  status: null,
  route: { needsPerson: true, reasons: ["over_amount"] },
  proposal: { outcome: "approved", rationale: "Business reason given.", citedFields: ["text", "amountCents"], version: 1 },
  costUsd: 0.002,
  ...over,
});

describe("eval cases", () => {
  it("the held-out set never contains the sample item", () => {
    expect(SETS.heldout.exclude).toContain("ITEM-0001");
    expect(casesFor("heldout").map((c: { itemId: string }) => c.itemId)).not.toContain("ITEM-0001");
    expect(casesFor("tuned").map((c: { itemId: string }) => c.itemId)).toContain("ITEM-0001");
  });

  it("the two seeds produce different cases", () => {
    const tuned = casesFor("tuned");
    const heldout = casesFor("heldout");
    expect(tuned.length).toBeGreaterThan(20);
    expect(heldout.length).toBeGreaterThan(20);
    const ids = new Set(tuned.map((c: { itemId: string }) => c.itemId));
    expect(heldout.every((c: { itemId: string }) => !ids.has(c.itemId))).toBe(true);
    const labels = (cases: Array<{ expectOutcome: string }>) => cases.map((c) => c.expectOutcome).join();
    expect(labels(tuned)).not.toBe(labels(heldout));
  });

  it("sets.json uses the seeds the MCP server serves and says what is held out", () => {
    expect(SETS.tuned).toMatchObject({ seed: SEEDS.tuned, heldOut: false, heldOutSince: null });
    // heldOutSince is the date the agent was scaffolded: pnpm create-agent sets it.
    expect(SETS.heldout).toMatchObject({ seed: SEEDS.heldout, heldOut: true, heldOutSince: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/), frozenAtPrompt: "2026-12-01.1" });
    expect(JSON.parse(readFileSync(new URL("../evals/sets.json", import.meta.url), "utf8"))).toEqual(SETS);
  });

  it("have unique ids and expectations that follow the item's label and the routing rules", () => {
    expect(new Set(CASES.map((c: { id: string }) => c.id)).size).toBe(CASES.length);
    const items = new Map([...generateItems(SEEDS.tuned, 40, 2), ...generateItems(SEEDS.heldout, 40, 1002)].map((i) => [i.id, i]));
    for (const c of CASES as Array<{ itemId: string; expectRoute: string; expectOutcome: string }>) {
      const item = items.get(c.itemId)!;
      expect(c.expectOutcome).toBe(item.label);
      const mustGate = item.amountCents >= agentConfig.approval.amountCents || (agentConfig.approval.alwaysFor as readonly string[]).includes(item.category) || item.label === "rejected";
      expect(c.expectRoute).toBe(mustGate ? "gate" : "direct");
    }
  });

  it("cover both routes and both outcomes in each set", () => {
    for (const set of ["tuned", "heldout"] as const) {
      const cases = casesFor(set) as Array<{ expectRoute: string; expectOutcome: string }>;
      expect(new Set(cases.map((c) => c.expectRoute))).toEqual(new Set(["gate", "direct"]));
      expect(new Set(cases.map((c) => c.expectOutcome))).toEqual(new Set(["approved", "rejected"]));
    }
  });

  it("selectCases filters by set, id and limit", () => {
    expect(selectCases({}).length).toBe(CASES.length);
    expect(selectCases({ EVAL_SET: "heldout" }).every((c: { set: string }) => c.set === "heldout")).toBe(true);
    expect(selectCases({ EVAL_CASES: "tuned-ITEM-0001" }).map((c: { id: string }) => c.id)).toEqual(["tuned-ITEM-0001"]);
    expect(selectCases({ EVAL_LIMIT: "3" })).toHaveLength(3);
    expect(() => selectCases({ EVAL_SET: "nope" })).toThrow(/EVAL_SET/);
  });
});

describe("eval runs", () => {
  it("never start with the case prefix, so the portal does not list them as cases", () => {
    const id = evalWorkflowId("202612010930", "tuned-ITEM-0001");
    expect(id).toBe(`eval-202612010930-${agentConfig.name}-tuned-ITEM-0001`);
    expect(id.startsWith(agentConfig.casePrefix)).toBe(false);
  });
});

describe("scoreCase", () => {
  it("passes a matching summary", () => {
    const { pass, checks } = scoreCase(gateCase, summary());
    expect(pass).toBe(true);
    expect(checks.map(([name]: Check) => name)).toEqual(["route", "outcome", "cited"]);
  });

  it("fails a wrong route", () => {
    const direct = summary({ route: { needsPerson: false, reasons: [] } });
    expect(failed(scoreCase(gateCase, direct).checks)).toEqual(["route"]);
  });

  it("fails a wrong outcome", () => {
    const rejected = summary({ proposal: { outcome: "rejected", rationale: "x", citedFields: ["text"], version: 1 } });
    expect(failed(scoreCase(gateCase, rejected).checks)).toEqual(["outcome"]);
  });

  it("fails a proposal with no cited fields", () => {
    const uncited = summary({ proposal: { outcome: "approved", rationale: "x", citedFields: [], version: 1 } });
    const result = scoreCase(gateCase, uncited);
    expect(result.pass).toBe(false);
    expect(failed(result.checks)).toEqual(["cited"]);
  });

  it("fails a blocked run, which has no route or proposal", () => {
    const blocked = summary({ stage: "done", status: "blocked", route: null, proposal: null });
    expect(failed(scoreCase(gateCase, blocked).checks)).toEqual(["route", "outcome", "cited"]);
  });
});

describe("report tally", () => {
  it("counts passes per measure", () => {
    const ok = scoreCase(gateCase, summary());
    const bad = scoreCase(gateCase, summary({ route: { needsPerson: false, reasons: [] } }));
    const rows = tally([ok, bad]);
    expect(rows.map((r: { check: string }) => r.check)).toEqual(MEASURES.map((m: { check: string }) => m.check));
    expect(rows.find((r: { check: string }) => r.check === "route")).toMatchObject({ passed: 1, of: 2 });
    expect(rows.find((r: { check: string }) => r.check === "cited")).toMatchObject({ passed: 2, of: 2 });
  });
});
