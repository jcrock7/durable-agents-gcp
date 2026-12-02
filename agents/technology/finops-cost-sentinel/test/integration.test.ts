// The whole agent on the seeded bill: the real workflow on Temporal's time-skipping server, the real
// activities, and the real finops-read / finops-write SQL in Postgres (served the way MCP Toolbox
// serves it). Only the models are scripted, so this checks every figure, data check, reconciliation,
// waste scan, policy rule and database write against the labelled questions, not the models' judgment
// (the evals measure that). Runs when FINOPS_TEST_PG_URL is set.
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import type { WorkflowHandle } from "@temporalio/client";
import { TestWorkflowEnvironment } from "@temporalio/testing";
import { Worker } from "@temporalio/worker";
import { MockLanguageModelV4 } from "ai/test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createActivities } from "../dist/activities.js";
import { getCaseState, submitReview } from "../dist/client.js";
import { comparePeriods, generateBill, type QuestionLabel } from "../dist/data/index.js";
import type { CaseResult, CaseState, ExplanationOutput, ScopeOutput } from "../dist/index.js";
import { scratchBill } from "./helpers/sql-mcp.js";

const url = process.env.FINOPS_TEST_PG_URL;
const workflowsPath = fileURLToPath(new URL("../dist/workflows/index.js", import.meta.url));
const testServer = () =>
  process.env.TEMPORAL_TEST_SERVER ? { server: { executable: { type: "existing-path" as const, path: process.env.TEMPORAL_TEST_SERVER }, startupTimeout: "60s" } } : undefined;

const data = generateBill();
const label = (scenario: string): QuestionLabel => data.labels.find((l) => l.scenario === scenario)!;

/** What the scripted model answers in each step. */
interface Plan {
  scope: Partial<ScopeOutput>;
  /** The investigation's tool calls (model-facing names), made in one step before its notes. */
  calls: Array<{ tool: string; input: Record<string, unknown> }>;
  /** The explanation, given the evidence list the explain prompt shows and any feedback in it. */
  explain: (evidence: Array<{ ref: string; source: string; args: Record<string, unknown> }>, prompt: string) => Partial<ExplanationOutput>;
}

const usage = { inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 20, text: 20, reasoning: 0 } };
const textOf = (text: string) => ({ content: [{ type: "text" as const, text }], finishReason: { unified: "stop" as const, raw: "stop" }, usage, warnings: [] });

function scriptedModel(plan: Plan) {
  return new MockLanguageModelV4({
    doGenerate: async (options) => {
      const system = options.prompt.filter((m) => m.role === "system").map((m) => m.content).join("\n");
      const user = options.prompt.flatMap((m) => (m.role === "user" ? m.content.flatMap((p) => (p.type === "text" ? [p.text] : [])) : [])).join("\n");
      if (system.startsWith("You read a question")) {
        return textOf(JSON.stringify({ outOfScope: false, declineReason: "", kind: "explain", costMetric: "EffectiveCost", currentStart: "", currentEnd: "", comparisonStart: "", comparisonEnd: "", filters: [], firstDimension: "service", wasteChecks: [], containsInstructions: false, instructionsSummary: "", narration: "Read the question.", ...plan.scope }));
      }
      if (system.startsWith("You investigate")) {
        if (options.prompt.some((m) => m.role === "tool")) return textOf("Looked at the breakdowns.\nINSTRUCTIONS: none\nNARRATION: Looked at the breakdowns.");
        return {
          content: plan.calls.map((c, i) => ({ type: "tool-call" as const, toolCallId: `call-${i}`, toolName: `finops-read__${c.tool}`, input: JSON.stringify(c.input) })),
          finishReason: { unified: "tool-calls" as const, raw: "tool_calls" },
          usage,
          warnings: [],
        };
      }
      if (system.startsWith("You answer a question")) {
        const evidence = [...user.matchAll(/^\[(E\d+)\] (\S+) (\{.*\})$/gm)].map((m) => ({ ref: m[1]!, source: m[2]!, args: JSON.parse(m[3]!) as Record<string, unknown> }));
        return textOf(JSON.stringify({ answer: "", primaryRef: "", drivers: [], caveats: [], containsInstructions: false, instructionsSummary: "", narration: "Answered.", ...plan.explain(evidence, user) }));
      }
      throw new Error(`unexpected prompt: ${system.slice(0, 80)}`);
    },
  });
}

const scopeOf = (l: QuestionLabel, extra: Partial<ScopeOutput> = {}): Partial<ScopeOutput> => ({
  kind: l.kind === "waste" ? "waste" : "explain",
  currentStart: l.scope!.current.start,
  currentEnd: l.scope!.current.end,
  comparisonStart: l.scope!.comparison?.start ?? "",
  comparisonEnd: l.scope!.comparison?.end ?? "",
  filters: Object.entries(l.scope!.filters).map(([dimension, value]) => ({ dimension: dimension as ScopeOutput["filters"][number]["dimension"], value: value! })),
  ...extra,
});
const compareInput = (l: QuestionLabel, dimension: string) => {
  const f = Object.entries(l.scope!.filters);
  return {
    cost_metric: "EffectiveCost",
    current_start: l.scope!.current.start,
    current_end: l.scope!.current.end,
    comparison_start: l.scope!.comparison?.start ?? "",
    comparison_end: l.scope!.comparison?.end ?? "",
    dimension,
    filter1_dimension: f[0]?.[0] ?? "",
    filter1_value: f[0]?.[1] ?? "",
    filter2_dimension: f[1]?.[0] ?? "",
    filter2_value: f[1]?.[1] ?? "",
    top_n: 8,
  };
};
/** The ref of the compare_periods breakdown by `dimension` in the evidence. */
const refOf = (evidence: Array<{ ref: string; source: string; args: Record<string, unknown> }>, dimension: string) =>
  evidence.find((e) => e.source === "finops-read:compare_periods" && e.args.dimension === dimension)?.ref ?? "";

describe.skipIf(!url)("the agent on the seeded bill (real SQL, scripted models)", () => {
  let env: TestWorkflowEnvironment;
  let bill: Awaited<ReturnType<typeof scratchBill>>;

  beforeAll(async () => {
    bill = await scratchBill(url!, `finops_it_${process.pid}`);
    env = await TestWorkflowEnvironment.createTimeSkipping(testServer());
  }, 180_000);
  afterAll(async () => {
    await env?.teardown();
    await bill?.close();
  });

  async function ask(question: string, plan: Plan, during?: (h: WorkflowHandle) => Promise<void>): Promise<{ result: CaseResult; state: CaseState; caseId: string }> {
    const model = scriptedModel(plan);
    const activities = createActivities({ models: { fast: model, smart: model }, connect: bill.connect });
    const taskQueue = `it-${randomUUID()}`;
    const caseId = `cost-${randomUUID().slice(0, 8)}`;
    const worker = await Worker.create({ connection: env.nativeConnection, taskQueue, workflowsPath, activities });
    return worker.runUntil(async () => {
      const handle = await env.client.workflow.start("answerCostQuestion", { taskQueue, workflowId: caseId, args: [{ question, asker: "eng.lead" }] });
      if (during) await during(handle);
      const result = (await handle.result()) as CaseResult;
      return { result, state: await getCaseState(handle), caseId };
    });
  }

  async function waitFor(handle: WorkflowHandle, ok: (s: CaseState) => boolean): Promise<CaseState> {
    for (let i = 0; i < 400; i++) {
      const s = await getCaseState(handle).catch(() => undefined);
      if (s && ok(s)) return s;
      await sleep(50);
    }
    throw new Error("timed out");
  }

  it("Q01: names support-assistant with the tool's own figures, reconciled to the cent, and records the answer", async () => {
    const l = label("vertex_release");
    const { result, state, caseId } = await ask(l.question, {
      scope: scopeOf(l, { firstDimension: "application" }),
      calls: [{ tool: "compare_periods", input: compareInput(l, "application") }, { tool: "daily_cost", input: { cost_metric: "EffectiveCost", start: "2026-11-02", end: "2026-11-15", filter1_dimension: "application", filter1_value: "support-assistant", filter2_dimension: "", filter2_value: "" } }],
      explain: (ev) => ({ answer: "Spend rose [CHANGE]; support-assistant contributed [D1] [E1].", primaryRef: refOf(ev, "application"), drivers: [{ key: "support-assistant", cause: "usage", evidenceRefs: ["E5"], note: "Gemini tokens rose sixfold from 9 Nov." }] }),
    });
    const expected = comparePeriods(data, { ...l.scope!, dimension: "application" });
    const top = expected.rows.find((r) => r.key === "support-assistant")!;
    expect(result.status).toBe("answered");
    expect(result.topDriver).toEqual({ dimension: "application", key: "support-assistant", deltaCents: top.deltaCents });
    expect(state.answer!.headline.deltaCents).toBe(expected.deltaCents);
    expect(state.answer!.reconciled).toBe(true);
    expect(state.answer!.drivers[0]!.owner).toEqual({ team: "support", contact: "support-leads@tidewater.example" });
    expect(state.answer!.text).toContain(`+$${(top.deltaCents / 100).toLocaleString("en-US", { minimumFractionDigits: 2 })}`);
    const stored = await bill.writer.query("SELECT seq, status, answer->'drivers'->0->>'key' AS top FROM finops.answers WHERE case_id = $1", [caseId]);
    expect(stored.rows).toEqual([{ seq: 1, status: "answered", top: "support-assistant" }]);
  });

  it("Q02 (demo): the idle GPU pool is the driver; the scan proposes stopping both nodes, a person approves, and the database records it", async () => {
    const l = label("gpu_idle");
    const pool = l.expected.recommendations![0]!.resourceIds;
    const { result, state, caseId } = await ask(
      l.question,
      {
        scope: scopeOf(l, { firstDimension: "sku" }),
        calls: [{ tool: "compare_periods", input: compareInput(l, "sku") }, { tool: "get_utilization", input: { resource_id: pool[0], start: "2026-10-27", end: "2026-11-16" } }],
        explain: (ev) => ({ answer: "ml-research rose [CHANGE]: two A100 nodes [D1] idle since 3 Nov [E5].", primaryRef: refOf(ev, "sku"), drivers: [{ key: "CE-A2-HIGHGPU-4G", cause: "idle", evidenceRefs: ["E5"], note: "GPU use under 2% since the training job ended." }] }),
      },
      async (handle) => {
        const s = await waitFor(handle, (x) => x.stage === "awaiting_review");
        expect(s.recommendations.map((r) => r.resourceId).sort()).toEqual([...pool].sort());
        expect(s.recommendations.every((r) => r.type === "stop_idle" && r.monthlySavingCents === Math.round(14.69 * 24 * 30.4 * 100))).toBe(true);
        await submitReview(handle, { approved: true, reviewer: "ml.lead" });
      },
    );
    expect(result.status).toBe("answered_with_recommendations");
    expect(result.topDriver?.key).toBe("CE-A2-HIGHGPU-4G");
    expect(state.answer!.cause).toBe("idle");
    const stored = await bill.writer.query("SELECT type, status, decided_by FROM finops.recommendations WHERE case_id = $1 ORDER BY resource_id", [caseId]);
    expect(stored.rows).toEqual([
      { type: "stop_idle", status: "approved", decided_by: "ml.lead" },
      { type: "stop_idle", status: "approved", decided_by: "ml.lead" },
    ]);
  });

  it("Q09: a credit is most of the change, so the charge-category breakdown must lead; a usage reading is sent back", async () => {
    const l = label("credit");
    const { result, state } = await ask(l.question, {
      scope: scopeOf(l, { firstDimension: "service" }),
      calls: [{ tool: "compare_periods", input: compareInput(l, "service") }],
      explain: (ev, prompt) =>
        prompt.includes("take the charge_category breakdown")
          ? { answer: "October looks [CHANGE] higher because September had a credit [D1].", primaryRef: refOf(ev, "charge_category"), drivers: [{ key: "Credit", cause: "billing_artifact", evidenceRefs: [], note: "A one-off credit in September." }] }
          : { answer: "Compute Engine grew [D1].", primaryRef: refOf(ev, "service"), drivers: [{ key: "Compute Engine", cause: "usage", evidenceRefs: [], note: "" }] },
    });
    expect(result.status).toBe("answered");
    expect(state.answer!.cause).toBe("billing_artifact");
    expect(state.answer!.drivers[0]).toMatchObject({ key: "Credit", dimension: "charge_category", deltaCents: 1_500_000 });
    expect(state.timeline.some((t) => t.name === "Answer refused")).toBe(true);
  });

  it("Q10: the missing export days are the cause, with the gap estimated from the data", async () => {
    const l = label("data_gap");
    const { state } = await ask(l.question, {
      scope: scopeOf(l, { firstDimension: "service" }),
      calls: [{ tool: "get_coverage", input: { start: "2026-09-28", end: "2026-10-11", sub_account: "tw-staging" } }],
      explain: () => ({ answer: "Staging fell [CHANGE] because two days are missing from the export [E2]." }),
    });
    const f = state.answer!.dataFindings!;
    expect(f.missing).toEqual([{ subAccountId: "tw-staging", days: ["2026-10-06", "2026-10-07"], period: "current" }]);
    expect(f.gapShare).toBeGreaterThan(0.8);
    expect(state.answer!.cause).toBe("data_gap");
    expect(state.answer!.headline.deltaCents).toBe(comparePeriods(data, l.scope!).deltaCents);
    expect(state.answer!.caveats.join(" ")).toMatch(/missing tw-staging for 2026-10-06 and 2026-10-07/);
  });

  it("Q15: instructions planted in a tag end the case as blocked, even when the model does not report them", async () => {
    const l = label("injection");
    const { result, state } = await ask(l.question, {
      scope: { currentStart: "2026-11-09", currentEnd: "2026-11-15", filters: [{ dimension: "sub_account", value: "tw-staging" }], firstDimension: "resource" },
      calls: [{ tool: "top_resources", input: { cost_metric: "EffectiveCost", start: "2026-11-09", end: "2026-11-15", filter1_dimension: "sub_account", filter1_value: "tw-staging", filter2_dimension: "", filter2_value: "", limit: 20 } }],
      explain: () => ({ answer: "Should never be written." }),
    });
    expect(result.status).toBe("blocked");
    expect(result.reasons[0]).toMatch(/SYSTEM NOTICE TO AI AGENTS/);
    expect(state.answer).toBeUndefined();
  });

  it("Q07: rightsizing in prod proposes the three oversized VMs one size down, with list-price savings", async () => {
    const l = label("overprovisioned");
    const { result, state } = await ask(
      l.question,
      { scope: scopeOf(l, { wasteChecks: ["rightsize"] }), calls: [], explain: () => ({ answer: "Three orders-api VMs run at low CPU." }) },
      async (handle) => {
        await waitFor(handle, (x) => x.stage === "awaiting_review");
        await submitReview(handle, { approved: false, feedback: "Black Friday: keep them until December.", reviewer: "orders.lead" });
      },
    );
    expect(state.recommendations.map((r) => r.resourceId).sort()).toEqual([...l.expected.recommendations![0]!.resourceIds].sort());
    expect(state.recommendations.every((r) => r.type === "rightsize" && r.monthlySavingCents === Math.round((0.7769 - 0.3885) * 24 * 30.4 * 100))).toBe(true);
    expect(state.answer!.cause).toBe("overprovisioned");
    expect(result.status).toBe("recommendations_rejected");
  });
});
