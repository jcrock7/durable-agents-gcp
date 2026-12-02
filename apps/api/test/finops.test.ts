import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../dist/app.js";
import { deadlineOf } from "../dist/decision.js";
import { FINOPS_SAMPLE_QUESTION } from "../dist/demo.js";
import { finopsOf, finopsWritesOf } from "../dist/finops.js";
import { agentById } from "../dist/registry.js";
import type { KubernetesSource, LiteLLMSource, RunInfo, TemporalSource } from "../dist/sources.js";
import { approvedOpen, C, declined, POOL, waiting } from "./fixtures/finops-case.js";

const CASE = "cost-2";
const OPEN = "cost-3";
const CASES: Record<string, unknown> = { [CASE]: waiting, [OPEN]: approvedOpen, "cost-1": declined };
const runOf = (workflowId: string, status = "RUNNING"): RunInfo => ({ workflowId, runId: "r1", type: "answerCostQuestion", status, startTime: C(0) });
let listed: RunInfo[] = [];
const temporal: TemporalSource = {
  listRuns: vi.fn(async (q: string) => {
    const id = /WorkflowId = '([^']+)'/.exec(q)?.[1];
    if (id) return CASES[id] ? [runOf(id, id === "cost-1" ? "COMPLETED" : "RUNNING")] : [];
    return q.includes("answerCostQuestion") ? listed : [];
  }),
  count: vi.fn(async () => 0),
  query: vi.fn(async (id: string) => CASES[id] as never),
  update: vi.fn(async () => ({ accepted: true, seq: 3 }) as never),
  signal: vi.fn(async () => undefined),
  start: vi.fn(async () => undefined),
  healthy: vi.fn(async () => true),
};
const litellm: LiteLLMSource = { keys: vi.fn(async () => []), healthy: vi.fn(async () => true) };
const kubernetes: KubernetesSource = { deployments: vi.fn(async () => []), postgresReady: vi.fn(async () => true) };

const app = buildApp({ temporal, litellm, kubernetes });
const demo = buildApp({ temporal, litellm, kubernetes, demo: { erp: { raiseNextSample: vi.fn(async () => undefined) } } });
beforeAll(async () => Promise.all([app.ready(), demo.ready()]));
afterAll(async () => Promise.all([app.close(), demo.close()]));
beforeEach(() => {
  vi.mocked(temporal.start).mockReset().mockResolvedValue(undefined);
  vi.mocked(temporal.update).mockReset().mockResolvedValue({ accepted: true, seq: 3 } as never);
  listed = [runOf(CASE), runOf(OPEN), runOf("cost-1", "COMPLETED")];
});

describe("Cost Sentinel in the portal", () => {
  it("is listed as built, with its task queue, clocks and words from its config", async () => {
    const agents = (await app.inject("/api/agents")).json();
    const f = agents.find((a: { id: string }) => a.id === "finops-cost-sentinel");
    expect(f.status).not.toBe("coming_soon");
    expect(f).toMatchObject({
      built: true,
      taskQueue: "finops-cost-sentinel",
      caseType: "answerCostQuestion",
      casePrefix: "cost-",
      stateQuery: "caseState",
      keyAlias: "agent-finops-cost-sentinel",
      tools: ["finops-read", "finops-write"],
      schedule: { reviewDays: 7, onExpiry: expect.stringMatching(/not reviewed; nothing changes/) },
      vocabulary: { case: "Question", citePrefix: "E", figures: "Change", approve: "Approve Recommendations" },
    });
    expect(f.blurb).not.toMatch(/Monday|pull request/);
    expect(f.approval.alwaysFor).toEqual(["stop_idle", "rightsize", "schedule_hours"]);
    expect(f.guardrails.join(" ")).toMatch(/never a SQL statement/);
    expect(f.guardrails.join(" ")).toMatch(/tw-prod/);
    expect(Object.keys(f.writes)).toEqual(["github:create_branch", "github:push_files", "github:create_pull_request", "finops-write:record_answer", "finops-write:record_recommendation", "finops-write:set_recommendation_status"]);
    expect(f.layout.case.main).toEqual(expect.arrayContaining(["answer", "drivers", "proposal", "followup"]));
  });

  it("summarizes a case by its question, with the headline change and cost so far", async () => {
    const cases = (await app.inject("/api/agents/finops-cost-sentinel/cases")).json();
    const c = cases.find((x: { workflowId: string }) => x.workflowId === CASE);
    expect(c).toMatchObject({
      agentId: "finops-cost-sentinel",
      ref: CASE,
      title: "Why did ml-research spend go up over the last two weeks?",
      stage: "awaiting_review",
      status: null,
      needsPerson: true,
      changeCents: 518_218,
      detail: "Waiting for a decision: 2 recommendations, $21,435.64 a month",
    });
    expect(c.costUsd).toBeCloseTo(0.0077, 6);
    const d = cases.find((x: { workflowId: string }) => x.workflowId === "cost-1");
    expect(d).toMatchObject({ status: "declined", needsPerson: false, reason: expect.stringMatching(/Google Cloud only/) });
    expect(d.changeCents).toBeUndefined();
    const queue = (await app.inject("/api/cases?needs=1")).json();
    expect(queue.cases.map((x: { workflowId: string }) => x.workflowId)).toEqual([CASE]);
    const found = (await app.inject("/api/cases?q=ml-research")).json();
    expect(found.cases.map((x: { workflowId: string }) => x.workflowId).sort()).toEqual([CASE, OPEN]);
  });

  it("serves a case: the answer, drivers, recommendations, evidence and when the review expires", async () => {
    const res = await app.inject(`/api/cases/${CASE}`);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.agentId).toBe("finops-cost-sentinel");
    expect(body.deadline).toEqual({ expiresAt: "2026-12-06T08:06:00.000Z", onExpiry: expect.stringMatching(/recorded as not reviewed/) });
    expect(body.remediation).toBeUndefined();
    expect(body.facts).toBeNull();
    const f = body.finops;
    expect(f.question).toBe("Why did ml-research spend go up over the last two weeks?");
    expect(f.answer.headline).toEqual({ currentCents: 1_420_355, comparisonCents: 902_137, deltaCents: 518_218, flat: false });
    expect(f.answer.drivers.map((d: { key: string; deltaCents: number }) => [d.key, d.deltaCents])).toEqual([["CE-A2-HIGHGPU-4G", 493_584]]);
    // The drivers and the everything-else row add up to the headline change.
    expect(f.answer.drivers.reduce((s: number, d: { deltaCents: number }) => s + d.deltaCents, 0) + f.answer.otherCents).toBe(f.answer.headline.deltaCents);
    expect(f.earlier).toEqual([]);
    expect(f.recommendations.map((r: { resourceId: string; monthlySavingCents: number; status: string }) => [r.resourceId, r.monthlySavingCents, r.status])).toEqual([
      [POOL(1), 1_071_782, "proposed"],
      [POOL(2), 1_071_782, "proposed"],
    ]);
    expect(f.proposedSavingCents).toBe(2_143_564);
    expect(f).toMatchObject({ canAsk: false, followUpsLeft: 5, followUpLimit: 5 });
    expect(f.openUntil).toBeUndefined();
    expect(f.evidence.map((e: { ref: string }) => e.ref)).toEqual(["E1", "E2", "E3", "E4", "E5", "E6", "E7", "E8", "E9"]);
    expect(f.evidence[4]).toMatchObject({ ref: "E5", cited: true, title: "Spend by SKU", body: expect.stringMatching(/\$14,203\.55 \(2026-11-03 to 2026-11-16\) against \$9,021\.37.*\+\$5,182\.18.*CE-A2-HIGHGPU-4G at \+\$4,935\.84/) });
    expect(f.evidence[1]).toMatchObject({ ref: "E2", cited: false, title: "Get coverage" });
    // Recording the answer and the proposed recommendations are published rules, not a decision.
    expect(body.writes.map((w: { label: string; by: string }) => [w.label, w.by])).toEqual([
      ["Answer recorded", "rule"],
      ["Recommendation recorded", "rule"],
      ["Recommendation recorded", "rule"],
    ]);
  });

  it("credits each recommendation decision to the reviewer who made it, and an expiry to the deadline", async () => {
    const body = (await app.inject(`/api/cases/${OPEN}`)).json();
    const decided = body.writes.filter((w: { ref: string }) => w.ref === "finops-write:set_recommendation_status");
    expect(decided.map((w: { by: string; who?: string; why: string }) => [w.by, w.who, w.why])).toEqual([
      ["person", "maria.lead@tidewater.example", "Approved by maria.lead@tidewater.example."],
      ["person", "maria.lead@tidewater.example", "Approved by maria.lead@tidewater.example."],
    ]);
    expect(body.deadline).toBeNull();
    expect(body.finops).toMatchObject({ canAsk: true, followUpsLeft: 4, openUntil: "2026-12-06T08:40:00.000Z" });
    expect(body.finops.earlier.map((a: { seq: number }) => a.seq)).toEqual([1]);
    expect(body.finops.answer.seq).toBe(2);
    expect(body.finops.evidence.find((e: { ref: string }) => e.ref === "E10")).toMatchObject({ cited: true });
  });

  it("an expired review's decision is credited to the deadline rule", () => {
    const f = agentById("finops-cost-sentinel")!;
    const w = finopsWritesOf({ ...waiting, toolCalls: [{ ref: "finops-write:set_recommendation_status", outcome: "ok", at: C(50), args: { recommendation_id: 1, status: "expired", decided_by: "" } }] }, f.writes);
    expect(w).toEqual([expect.objectContaining({ by: "rule", why: expect.stringMatching(/Nobody decided within 7 days/) })]);
    expect(deadlineOf(waiting, 7, f.schedule?.onExpiry)?.onExpiry).toMatch(/nothing changes/);
    expect(finopsOf({ ...declined })).toMatchObject({ question: "How much did we spend on AWS this month?", earlier: [], recommendations: [], canAsk: false });
    expect(finopsOf({ stage: "scoping" })).toBeUndefined();
  });

  it("starts a question as cost-<n>, one more than the highest number in use", async () => {
    for (const question of ["", "ab", "x".repeat(601)]) {
      expect((await app.inject({ method: "POST", url: "/api/agents/finops-cost-sentinel/questions", payload: { question } })).statusCode).toBe(400);
    }
    expect((await app.inject({ method: "POST", url: "/api/agents/finops-cost-sentinel/questions", payload: {} })).statusCode).toBe(400);
    expect(temporal.start).not.toHaveBeenCalled();
    const res = await app.inject({ method: "POST", url: "/api/agents/finops-cost-sentinel/questions", payload: { question: "  Why did BigQuery spend spike?  " } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ workflowId: "cost-4" });
    expect(temporal.start).toHaveBeenCalledWith("answerCostQuestion", "finops-cost-sentinel", "cost-4", { question: "Why did BigQuery spend spike?", asker: "local-user" });
  });

  it("takes the next number when two questions pick the same one", async () => {
    const taken = Object.assign(new Error("Workflow execution already started"), { name: "WorkflowExecutionAlreadyStartedError" });
    vi.mocked(temporal.start).mockRejectedValueOnce(taken);
    const res = await app.inject({ method: "POST", url: "/api/agents/finops-cost-sentinel/questions", payload: { question: "What are we paying for GPUs we don't use?" } });
    expect(res.json()).toEqual({ workflowId: "cost-5" });
    vi.mocked(temporal.start).mockRejectedValueOnce(new Error("temporal down"));
    expect((await app.inject({ method: "POST", url: "/api/agents/finops-cost-sentinel/questions", payload: { question: "What are we paying for GPUs?" } })).statusCode).toBe(500);
    listed = [];
    expect((await app.inject({ method: "POST", url: "/api/agents/finops-cost-sentinel/questions", payload: { question: "Why?!" } })).json()).toEqual({ workflowId: "cost-1" });
  });

  it("refuses a cross-site question", async () => {
    const res = await app.inject({ method: "POST", url: "/api/agents/finops-cost-sentinel/questions", headers: { "sec-fetch-site": "cross-site" }, payload: { question: "Why did spend jump?" } });
    expect(res.statusCode).toBe(403);
    expect(temporal.start).not.toHaveBeenCalled();
  });

  it("asks a follow-up on an open case through the ask update", async () => {
    const res = await app.inject({ method: "POST", url: `/api/cases/${OPEN}/ask`, payload: { question: " Which team owns the GPU nodes? " } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ accepted: true, seq: 3 });
    expect(temporal.update).toHaveBeenCalledWith(OPEN, "ask", { question: "Which team owns the GPU nodes?", asker: "local-user" });
  });

  it("answers 409 with the workflow's reason when the case refuses a follow-up, and 400 for a bad one", async () => {
    vi.mocked(temporal.update).mockRejectedValueOnce(Object.assign(new Error("Workflow Update failed"), { cause: new Error("this case is not taking follow-up questions") }));
    const res = await app.inject({ method: "POST", url: `/api/cases/${CASE}/ask`, payload: { question: "Break that down by team" } });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: "this case is not taking follow-up questions" });
    vi.mocked(temporal.update).mockRejectedValueOnce(new Error("at most 5 follow-up questions per case"));
    expect((await app.inject({ method: "POST", url: `/api/cases/${OPEN}/ask`, payload: { question: "And by region?" } })).json()).toEqual({ error: "at most 5 follow-up questions per case" });
    expect((await app.inject({ method: "POST", url: `/api/cases/${OPEN}/ask`, payload: { question: "x" } })).statusCode).toBe(400);
    // Only this agent's cases take questions.
    expect((await app.inject({ method: "POST", url: "/api/cases/cve-svc-auth-jsonwebtoken/ask", payload: { question: "Why is this open?" } })).statusCode).toBe(400);
  });

  it("passes approve and reject through the shared review update", async () => {
    const ok = await app.inject({ method: "POST", url: `/api/cases/${CASE}/review`, payload: { approved: true } });
    expect(ok.statusCode).toBe(200);
    expect(temporal.update).toHaveBeenLastCalledWith(CASE, "review", { approved: true, reviewer: "local-user" });
    await app.inject({ method: "POST", url: `/api/cases/${CASE}/review`, payload: { approved: false, feedback: "The training job restarts next week" } });
    expect(temporal.update).toHaveBeenLastCalledWith(CASE, "review", { approved: false, feedback: "The training job restarts next week", reviewer: "local-user" });
  });

  it("lists the finops MCP servers in Mission Control", async () => {
    const m = (await app.inject("/api/mission")).json();
    expect(m.servers.map((s: { name: string }) => s.name)).toEqual(expect.arrayContaining(["mcp-finops-read", "mcp-finops-write"]));
  });
});

describe("Cost Sentinel demo sample", () => {
  it("asks the seeded idle-GPU question as a new case", async () => {
    expect(FINOPS_SAMPLE_QUESTION).toBe("Why did ml-research spend go up over the last two weeks?");
    expect((await app.inject({ method: "POST", url: "/api/demo/finops-sample" })).statusCode).toBe(404);
    const res = await demo.inject({ method: "POST", url: "/api/demo/finops-sample" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ workflowId: "cost-4" });
    expect(temporal.start).toHaveBeenCalledWith("answerCostQuestion", "finops-cost-sentinel", "cost-4", { question: FINOPS_SAMPLE_QUESTION });
  });
});
