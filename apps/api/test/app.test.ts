import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp, factsOf, parseSkill, summarize } from "../dist/app.js";
import { AGENTS } from "../dist/registry.js";
import { outcomeOf } from "../dist/overview.js";
import type { KubernetesSource, LiteLLMSource, RunInfo, TemporalSource } from "../dist/sources.js";

const now = new Date().toISOString();
const runs: RunInfo[] = [
  { workflowId: "inv-20931", runId: "r2", type: "resolveInvoiceException", status: "RUNNING", startTime: now },
  // An older run of the same case (before a reset): must not show twice.
  { workflowId: "inv-20931", runId: "r1", type: "resolveInvoiceException", status: "TERMINATED", startTime: "2026-11-01T00:00:00.000Z", closeTime: "2026-11-01T01:00:00.000Z" },
  { workflowId: "inv-20556", runId: "r3", type: "resolveInvoiceException", status: "COMPLETED", startTime: now, closeTime: now },
];
const states: Record<string, unknown> = {
  "inv-20931": {
    invoiceId: "INV-20931",
    stage: "awaiting_review",
    proposal: { exceptionType: "price_variance", action: "accept_variance" },
    adjustment: { amountCents: 128_400 },
    facts: { vendorId: "V-1", vendorName: "Saltmarsh Lab Supply", dueDate: "2026-12-02", lines: [{ lineNo: 1, itemId: "ITM-1181", quantity: 170 }] },
    match: { totals: { invoiceCents: 981_330 } },
    route: { needsPerson: true, path: "post", reasons: ["accept_variance always needs a person", "amount 1284.00 is over the 1000.00 approval line"] },
    timeline: [
      { name: "Match", detail: "", at: "2026-11-20T00:00:00.000Z" },
      { name: "Propose resolution", detail: "", at: "2026-11-20T00:00:12.000Z" },
      { name: "Waiting for approval", detail: "", at: now },
    ],
    usage: [{ costUsd: 0.004 }, { costUsd: 0.001 }],
    toolCalls: [{ ref: "erp-write:post_resolution", caller: "model", outcome: "refused", at: now }],
  },
  "inv-20556": { invoiceId: "INV-20556", stage: "done", status: "blocked", reasons: ["instructions in the invoice"], timeline: [], usage: [], toolCalls: [] },
};

const temporal: TemporalSource = {
  listRuns: vi.fn(async (q: string) => (q.includes("resolveInvoiceException") ? runs : q.includes("WorkflowId = 'inv-20931'") ? [runs[0]!] : [])),
  count: vi.fn(async () => 3),
  query: vi.fn(async (id: string) => states[id] as never),
  update: vi.fn(async () => ({ accepted: true, draftVersion: 1 }) as never),
  signal: vi.fn(async () => undefined),
  start: vi.fn(async () => undefined),
  healthy: vi.fn(async () => true),
  termination: vi.fn(async () => ({ reason: "superseded by a re-run", identity: "ops@example.com" })),
};
const litellm: LiteLLMSource = {
  keys: vi.fn(async () => [{ alias: "agent-invoice-exception-resolver", spend: 2.85, maxBudget: 3, resetsAt: null }]),
  healthy: vi.fn(async () => true),
  models: vi.fn(async () => ({ fast: "vertex_ai/gemini-3.5-flash-lite", smart: "vertex_ai/gemini-3.5-pro" })),
};
const kubernetes: KubernetesSource = {
  deployments: vi.fn(async (names: string[]) => names.map((name) => ({ name, ready: 1, replicas: 1 }))),
  postgresReady: vi.fn(async () => true),
};

const SKILL = `---
name: ap-resolution-policy
description: test
version: "1.3"
---

| Action | Use when | Effect |
|---|---|---|
| \`accept_variance\` | The invoiced price is the contract price | Pay as invoiced. Always needs a person |
| \`escalate\` | The evidence **does not** settle the case | Hold and hand to an AP specialist |
`;
const skillsDir = mkdtempSync(join(tmpdir(), "skills-"));
mkdirSync(join(skillsDir, "invoice-exception-resolver", "ap-resolution-policy"), { recursive: true });
writeFileSync(join(skillsDir, "invoice-exception-resolver", "ap-resolution-policy", "SKILL.md"), SKILL);

const app = buildApp({ temporal, litellm, kubernetes, skillsDir });
beforeAll(async () => app.ready());
afterAll(async () => app.close());

describe("portal API", () => {
  it("lists every agent, with live figures for built ones and Coming soon for the rest", async () => {
    const agents = (await app.inject("/api/agents")).json();
    // Counted from the registry, so an agent added by pnpm create-agent keeps this passing.
    expect(agents).toHaveLength(AGENTS.length);
    const inv = agents.find((a: { id: string }) => a.id === "invoice-exception-resolver");
    expect(inv).toMatchObject({ status: "needs_review", needsPerson: 1, runs24h: 3, spend: { spentUsd: 2.85, budgetUsd: 3 } });
    expect(agents.filter((a: { status: string }) => a.status === "coming_soon")).toHaveLength(AGENTS.filter((a) => !a.built).length);
  });

  it("lists a case once, from its newest run", async () => {
    const cases = (await app.inject("/api/agents/invoice-exception-resolver/cases")).json();
    expect(cases.map((c: { workflowId: string }) => c.workflowId)).toEqual(["inv-20931", "inv-20556"]);
    expect(cases[0]).toMatchObject({ needsPerson: true, title: "INV-20931 · price variance", costUsd: 0.005 });
    expect(cases[1]).toMatchObject({ status: "blocked", needsPerson: false });
  });

  it("sends a review as the signed-in user, from the IAP header", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/cases/inv-20931/review",
      headers: { "x-goog-authenticated-user-email": "accounts.google.com:reviewer@example.com" },
      payload: { approved: true, reviewer: "someone-else" },
    });
    expect(res.statusCode).toBe(200);
    expect(temporal.update).toHaveBeenCalledWith("inv-20931", "review", { approved: true, reviewer: "reviewer@example.com" });
  });

  it("refuses bad ids and malformed reviews, and passes on the workflow's refusal", async () => {
    expect((await app.inject({ method: "POST", url: "/api/cases/..%2Fx/review", payload: { approved: true } })).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: "/api/cases/inv-20931/review", payload: { approved: "yes" } })).statusCode).toBe(400);
    vi.mocked(temporal.update).mockRejectedValueOnce(new Error("not waiting for review"));
    const refused = await app.inject({ method: "POST", url: "/api/cases/inv-20931/review", payload: { approved: true } });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error).toBe("not waiting for review");
  });

  it("escalates with a note, as neither an approval nor a send-back", async () => {
    vi.mocked(temporal.update).mockClear();
    const res = await app.inject({ method: "POST", url: "/api/cases/inv-20931/review", payload: { escalate: { note: "Buyer should confirm the price" } } });
    expect(res.statusCode).toBe(200);
    expect(temporal.update).toHaveBeenCalledWith("inv-20931", "review", { approved: false, escalate: { note: "Buyer should confirm the price" }, reviewer: "local-user" });
    expect((await app.inject({ method: "POST", url: "/api/cases/inv-20931/review", payload: { escalate: { note: " " } } })).statusCode).toBe(400);
  });

  it("gives every case its reason, amount and vendor", async () => {
    const cases = (await app.inject("/api/agents/invoice-exception-resolver/cases")).json();
    expect(cases[0]).toMatchObject({ amountCents: 128_400, vendorName: "Saltmarsh Lab Supply", reason: "accept_variance always needs a person; amount 1284.00 is over the 1000.00 approval line" });
    expect(cases[1]).toMatchObject({ reason: "instructions in the invoice" });
  });

  it("says who cancelled a run and why", async () => {
    vi.mocked(temporal.listRuns).mockResolvedValueOnce([{ workflowId: "inv-20931", runId: "r9", type: "resolveInvoiceException", status: "TERMINATED", startTime: now, closeTime: now }]);
    const res = (await app.inject("/api/cases/inv-20931")).json();
    expect(res.summary.reason).toBe("Cancelled by ops@example.com: superseded by a re-run");
  });

  it("returns the facts the workflow recorded, and derives them for runs from before it did", async () => {
    expect((await app.inject("/api/cases/inv-20931")).json().facts).toMatchObject({ source: "erp", vendorName: "Saltmarsh Lab Supply", dueDate: "2026-12-02" });
    const old = factsOf({
      evidence: [{ source: "docs:read_pdf_text", excerpt: "Kestrel Fasteners\nINVOICE\nDue date: 2026-11-19\n" }],
      match: { findings: [{ lineNo: 1, amountCents: 9_900, details: { poUnitPriceCents: 397, invoicedUnitPriceCents: 415 } }] },
    });
    expect(old).toEqual({ source: "derived", vendorName: "Kestrel Fasteners", dueDate: "2026-11-19", lines: [{ lineNo: 1, quantity: 550, unitPriceCents: 415 }] });
    expect(factsOf({ evidence: [] })).toBeUndefined();
  });

  it("searches, sorts and pages the case history", async () => {
    const all = (await app.inject("/api/cases")).json();
    expect(all).toMatchObject({ total: 2, offset: 0 });
    const byVendor = (await app.inject("/api/cases?q=saltmarsh")).json();
    expect(byVendor.cases.map((c: { workflowId: string }) => c.workflowId)).toEqual(["inv-20931"]);
    const byAmount = (await app.inject("/api/cases?sort=amount&dir=asc&limit=1")).json();
    expect(byAmount.cases.map((c: { workflowId: string }) => c.workflowId)).toEqual(["inv-20556"]);
    expect((await app.inject("/api/cases?sort=bogus")).statusCode).toBe(400);
  });

  it("serves a skill's action table for the version on disk only", async () => {
    const skill = (await app.inject("/api/agents/invoice-exception-resolver/skills/ap-resolution-policy?version=1.3")).json();
    expect(skill).toMatchObject({ name: "ap-resolution-policy", version: "1.3" });
    expect(skill.actions).toEqual([
      { action: "accept_variance", useWhen: "The invoiced price is the contract price", effect: "Pay as invoiced. Always needs a person" },
      { action: "escalate", useWhen: "The evidence does not settle the case", effect: "Hold and hand to an AP specialist" },
    ]);
    expect((await app.inject("/api/agents/invoice-exception-resolver/skills/ap-resolution-policy?version=1.2")).statusCode).toBe(404);
    expect((await app.inject("/api/agents/invoice-exception-resolver/skills/nope")).statusCode).toBe(404);
    expect(parseSkill("no front matter")).toBeUndefined();
  });

  it("reports who is signed in and where the identity came from", async () => {
    expect((await app.inject("/api/me")).json()).toEqual({ user: "local-user", source: "local", demoControls: false });
    expect((await app.inject({ url: "/api/me", headers: { "x-goog-authenticated-user-email": "accounts.google.com:a@b.c" } })).json()).toEqual({ user: "a@b.c", source: "iap", demoControls: false });
  });

  it("computes business figures from the loaded cases, without a rate below the sample floor", async () => {
    const { value } = (await app.inject("/api/mission")).json();
    expect(value).toMatchObject({ cases: 2, awaitingDecisionCents: 128_400, closed: 1, closedWithoutPerson: 0, medianSecondsToProposal: 12, manualCostPerCaseUsd: null });
    // The closed case was stopped by a guardrail: it needed a person, and says why.
    expect(value.whyPerson).toEqual([{ kind: "guardrail", group: "risk", label: "A guardrail stopped the run", cases: 1 }]);
    expect(value).toMatchObject({ rateFloor: 10, closedWithoutPersonPct: null });
  });

  it("names the model behind each gateway alias", async () => {
    const inv = (await app.inject("/api/agents")).json().find((a: { id: string }) => a.id === "invoice-exception-resolver");
    expect(inv.modelTiers).toEqual([
      { alias: "fast", model: "vertex_ai/gemini-3.5-flash-lite" },
      { alias: "smart", model: "vertex_ai/gemini-3.5-pro" },
    ]);
  });

  it("filters the case history to cases waiting on a person", async () => {
    const needs = (await app.inject("/api/cases?needs=1")).json();
    expect(needs.cases.map((c: { workflowId: string }) => c.workflowId)).toEqual(["inv-20931"]);
  });

  it("refuses an approval against the policy without a reason, before asking the workflow", async () => {
    const state = states["inv-20931"] as Record<string, any>;
    const route = state.route;
    state.route = { ...route, policyFit: { fits: false, expected: "request_credit_memo", why: "above contract" } };
    vi.mocked(temporal.update).mockClear();
    try {
      const bare = await app.inject({ method: "POST", url: "/api/cases/inv-20931/review", payload: { approved: true, feedback: "  " } });
      expect(bare.statusCode).toBe(400);
      expect(bare.json().error).toBe("a reason is required when approving against the policy");
      expect(temporal.update).not.toHaveBeenCalled();
      const given = await app.inject({ method: "POST", url: "/api/cases/inv-20931/review", payload: { approved: true, feedback: "Buyer agreed the price" } });
      expect(given.statusCode).toBe(200);
    } finally {
      state.route = route;
    }
  });

  it("returns the approval line as numbers for the case page", async () => {
    expect((await app.inject("/api/cases/inv-20931")).json()).toMatchObject({ threshold: { amountCents: 128_400, lineCents: 100_000 }, writes: [], decision: { sentBack: 0 } });
    const detail = (await app.inject("/api/cases/inv-20931")).json();
    expect(detail.personReasons.map((r: { kind: string }) => r.kind)).toEqual(["always", "approval_line"]);
    expect(detail.deadline).toMatchObject({ expiresAt: new Date(Date.parse(now) + 7 * 86_400_000).toISOString() });
  });

  it("builds Mission Control: health, figures, boundary events and servers", async () => {
    const m = (await app.inject("/api/mission")).json();
    expect(m.platform.every((p: { ok: boolean }) => p.ok)).toBe(true);
    expect(m.kpis).toMatchObject({ agentsLive: AGENTS.filter((a) => a.built).length, agentsTotal: AGENTS.length, needPerson: 1, stoppedByRule24h: 1, spendUsd: 2.85 });
    const kinds = m.events.map((e: { kind: string }) => e.kind);
    expect(kinds).toEqual(expect.arrayContaining(["Guardrail", "Allow-list", "Threshold", "Budget"]));
    expect(m.servers.map((s: { name: string }) => s.name)).toContain("mcp-match-engine");
  });

  it("gives each live agent its outcomes by day for the last 7 days, and its rates", async () => {
    const m = (await app.inject("/api/mission")).json();
    expect(m.agents.map((a: { agentId: string }) => a.agentId)).toEqual(AGENTS.filter((a) => a.built).map((a) => a.id));
    expect(m.agents.map((a: { agentId: string }) => a.agentId)).toEqual(expect.arrayContaining(["invoice-exception-resolver", "cve-remediator", "finops-cost-sentinel", "research-summarize"]));
    const inv = m.agents[0];
    expect(inv.days).toHaveLength(7);
    // Today: one case waiting on a person, one stopped by a guardrail.
    expect(inv.days[6]).toMatchObject({ day: now.slice(0, 10), waiting: 1, stopped: 1, auto: 0, decided: 0, open: 0 });
    expect(inv).toMatchObject({ cases: 2, capped: false, waiting: 1, waitingAmountCents: 128_400, oldestWaitingSince: now, medianSecondsToProposal: 12, alwaysReviewed: false, closedWithoutPersonPct: null });
    // A person approves every research brief: no "closed without a person" rate.
    expect(m.agents.find((a: { agentId: string }) => a.agentId === "research-summarize")).toMatchObject({ alwaysReviewed: true, closedWithoutPersonPct: null, cases: 0 });
  });
});

describe("overview outcomes", () => {
  const base = { workflowId: "x", startedAt: now, costUsd: 0 };
  it("sorts a case into one of five plain outcomes", () => {
    expect(outcomeOf({ summary: { ...base, temporalStatus: "COMPLETED", status: "resolved", needsPerson: false }, state: {} })).toBe("auto");
    expect(outcomeOf({ summary: { ...base, temporalStatus: "COMPLETED", status: "resolved", needsPerson: false }, state: { reviewer: "a@b.c" } })).toBe("decided");
    expect(outcomeOf({ summary: { ...base, temporalStatus: "RUNNING", status: null, needsPerson: true } })).toBe("waiting");
    expect(outcomeOf({ summary: { ...base, temporalStatus: "COMPLETED", status: "blocked", needsPerson: false } })).toBe("stopped");
    expect(outcomeOf({ summary: { ...base, temporalStatus: "RUNNING", status: "waiting", needsPerson: false } })).toBe("open");
    expect(outcomeOf({ summary: { ...base, temporalStatus: "TERMINATED", status: null, needsPerson: false } })).toBe("open");
  });
});

describe("research case summary", () => {
  const agent = AGENTS.find((a) => a.id === "research-summarize")!;
  const run = { workflowId: "research-abc", runId: "r", type: "researchAndSummarize", status: "RUNNING", startTime: "2026-11-22T00:00:00Z" } as RunInfo;
  it("is titled by its question, in capitals as a reference, with cost marked not recorded for runs that kept none", () => {
    const old = summarize(agent, run, { stage: "awaiting_review", usage: [], draft: { summary: "x" }, draftVersion: 1 });
    expect(old).toMatchObject({ ref: "RESEARCH-ABC", title: "Research question not recorded", costRecorded: false, needsPerson: true });
    const fresh = summarize(agent, run, { stage: "awaiting_review", question: "Why?", usage: [{ costUsd: 0.002 }], draft: { summary: "x" }, draftVersion: 1 });
    expect(fresh).toMatchObject({ title: "Why?", costRecorded: true, costUsd: 0.002 });
  });
});

describe("generic case summary", () => {
  const agent = AGENTS.find((a) => a.id === "invoice-exception-resolver")!;
  const run = { workflowId: "inv-abc", runId: "r", type: "resolveInvoiceException", status: "RUNNING", startTime: "2026-12-01T00:00:00Z" } as RunInfo;
  it("a case with state.ref uses it as the case reference", () => {
    expect(summarize(agent, run, { stage: "proposing", ref: "ITEM-0001", invoiceId: "INV-1", usage: [] }).ref).toBe("ITEM-0001");
    expect(summarize(agent, run, { stage: "proposing", invoiceId: "INV-1", usage: [] }).ref).toBe("INV-1");
    expect(summarize(agent, run, { stage: "proposing", usage: [] }).ref).toBe("inv-abc");
  });
  it("a case's amount is its adjustment's, else its item's", () => {
    expect(summarize(agent, run, { stage: "awaiting_review", item: { amountCents: 125_000 }, usage: [] }).amountCents).toBe(125_000);
    expect(summarize(agent, run, { stage: "awaiting_review", adjustment: { amountCents: -4_200 }, item: { amountCents: 125_000 }, usage: [] }).amountCents).toBe(-4_200);
    expect(summarize(agent, run, { stage: "awaiting_review", usage: [] }).amountCents).toBeUndefined();
  });
});
