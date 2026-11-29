import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../dist/app.js";
import { deadlineOf, personReasonsOf, writesOf } from "../dist/decision.js";
import { CVE_SAMPLE } from "../dist/demo.js";
import { evidenceSummaries } from "../dist/evidence.js";
import { agentById } from "../dist/registry.js";
import type { KubernetesSource, LiteLLMSource, RunInfo, TemporalSource } from "../dist/sources.js";

// A CVE Remediator case waiting on a reviewer: the caseState shape of agents/technology/cve-remediator/src/types.ts.
const T = (m: number) => `2026-11-29T10:${String(m).padStart(2, "0")}:00.000Z`;
const call = (ref: string, at: string, args: Record<string, unknown> = {}, caller = "workflow") => ({ id: `${ref}@${at}`, ref, server: ref.split(":")[0], tool: ref.split(":")[1], caller, args, outcome: "ok", durationMs: 5, at });
const advisory = { id: "GHSA-8cf7-32gw-wr33", aliases: ["CVE-2022-23539"], summary: "jsonwebtoken unrestricted key type could lead to legacy keys usage", severity: "high", cvss: 8.1, fixedIn: ["9.0.0"] };
const run = (passed: boolean, total: number, failed = 0) => ({ passed, phase: passed ? "done" : "test", exitCode: passed ? 0 : 1, summary: { total, failed, failures: [] }, lockfileDiff: "", files: [], log: "", durationMs: 30_000 });
const waiting = {
  service: "svc-auth",
  package: "jsonwebtoken",
  current: "8.5.1",
  sha: "0123456789abcdef0123456789abcdef01234567",
  stage: "awaiting_review",
  reasons: [],
  advisories: [advisory],
  requested: ["GHSA-8cf7-32gw-wr33"],
  fix: { version: "9.0.0", majorBump: true },
  exposure: { verdict: "reachable", citations: [{ path: "svc-auth/src/token.ts", line: 12 }], rationale: "The service verifies tokens with jwt.verify.", containsInstructions: false, instructionsSummary: "", narration: "" },
  baseline: run(true, 14),
  upgrade: run(true, 14),
  fixRounds: 0,
  patches: [],
  evidence: [
    { ref: "F1", source: "osv:scan_lockfile", args: { service: "svc-auth" }, excerpt: JSON.stringify(advisory) },
    { ref: "F2", source: "github:get_file_contents", args: { path: "svc-auth/src/token.ts" }, excerpt: "import jwt from 'jsonwebtoken';\nexport const check = (t: string) => jwt.verify(t, key);" },
  ],
  findings: [
    { ref: "F1", source: "osv:scan_lockfile", args: { service: "svc-auth" }, excerpt: JSON.stringify(advisory) },
    { ref: "F2", source: "github:get_file_contents", args: { path: "svc-auth/src/token.ts" }, excerpt: "import jwt from 'jsonwebtoken';" },
    { ref: "F3", source: "osv:choose_fix_version", args: {}, excerpt: "from 8.5.1 to 9.0.0; major bump: true" },
    { ref: "F4", source: "sandbox-runner:run_tests", args: { attempt: "baseline" }, excerpt: "unchanged main: passed, 14 tests" },
  ],
  pr: { title: "Upgrade jsonwebtoken to 9.0.0 in svc-auth", body: "Fixes GHSA-8cf7-32gw-wr33 [F1]. The service calls jwt.verify [F2]. Tests pass [F4]." },
  citationsValid: true,
  draftVersion: 1,
  route: { needsPerson: true, reasons: ["major_bump"] },
  feedback: [],
  remindersSent: 0,
  timeline: [
    { name: "Scan", at: T(0), detail: "svc-auth at 0123456: jsonwebtoken 8.5.1, GHSA-8cf7-32gw-wr33", state: "done" },
    { name: "Pick version", at: T(1), detail: "8.5.1 → 9.0.0 (major bump)", state: "done" },
    { name: "Draft pull request", at: T(4), detail: "Upgrade jsonwebtoken to 9.0.0 in svc-auth", state: "done" },
    { name: "Route", at: T(4), detail: "person: major_bump", state: "done" },
    { name: "Waiting for approval", at: T(5), detail: "major_bump", state: "now" },
  ],
  toolCalls: [call("osv:scan_lockfile", T(0)), call("github:get_file_contents", T(2), {}, "model")],
  skillVersions: { "pull-request-evidence": "1.0" },
  usage: [{ step: "assess exposure", model: "fast", inputTokens: 1, outputTokens: 1, costUsd: 0.003 }],
};

const CASE = "cve-svc-auth-jsonwebtoken";
const caseRun: RunInfo = { workflowId: CASE, runId: "r1", type: "remediateVulnerability", status: "RUNNING", startTime: T(0) };
let running: RunInfo[] = [];
const temporal: TemporalSource = {
  listRuns: vi.fn(async (q: string) => (q.includes("remediateVulnerability") && q.includes("ExecutionStatus = 'Running'") ? running : q.includes("remediateVulnerability") || q.includes(`WorkflowId = '${CASE}'`) ? [caseRun] : [])),
  count: vi.fn(async () => 1),
  query: vi.fn(async (id: string) => (id === CASE ? (waiting as never) : undefined)),
  update: vi.fn(async () => ({ accepted: true, draftVersion: 1 }) as never),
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
  vi.mocked(temporal.start).mockClear();
  running = [];
});

describe("CVE Remediator in the portal", () => {
  it("is listed as built, with its task queue and clocks from its config", async () => {
    const agents = (await app.inject("/api/agents")).json();
    const cve = agents.find((a: { id: string }) => a.id === "cve-remediator");
    expect(cve.status).not.toBe("coming_soon");
    expect(cve).toMatchObject({ built: true, taskQueue: "cve-remediator", caseType: "remediateVulnerability", casePrefix: "cve-", stateQuery: "caseState", keyAlias: "agent-cve-remediator", schedule: { reviewDays: 7 } });
    expect(cve.approval.alwaysFor).toEqual(["code_change", "major_bump", "exposure_unknown"]);
    expect(cve.guardrails.length).toBeGreaterThan(0);
    expect(cve.layout.case.main.length).toBeGreaterThan(0);
  });

  it("serves a case: findings keyed F1…, the decision, why it needs a person and when it expires", async () => {
    const res = await app.inject(`/api/cases/${CASE}`);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.agentId).toBe("cve-remediator");
    expect(Object.keys(body.evidence)).toEqual(["F1", "F2", "F3", "F4"]);
    expect(body.evidence.F1).toMatchObject({ title: "GHSA-8cf7-32gw-wr33", body: expect.stringMatching(/high.*CVSS 8\.1.*9\.0\.0/) });
    expect(body.decision).toEqual({ sentBack: 0 });
    expect(body.personReasons).toEqual([{ kind: "always", group: "policy", label: "A major version upgrade always needs a person", rule: "major_bump" }]);
    expect(body.deadline).toEqual({ expiresAt: "2026-12-06T10:05:00.000Z", onExpiry: expect.stringMatching(/no pull request is opened/) });
    expect(body.writes).toEqual([]);
    expect(body.threshold).toBeNull();
    expect(body.facts).toBeNull();
    expect(body.summary).toMatchObject({ ref: CASE, title: "jsonwebtoken 8.5.1 in svc-auth", needsPerson: true, costUsd: 0.003, stage: "awaiting_review" });
    // What approving writes: the branch and files the pull request pushes, and the findings the draft cites.
    expect(body.remediation).toEqual({
      branch: "cve/svc-auth/jsonwebtoken",
      baseSha: "0123456789abcdef0123456789abcdef01234567",
      files: ["svc-auth/package.json", "svc-auth/pnpm-lock.yaml"],
      cited: ["F1", "F2", "F4"],
      highestSeverity: "high",
    });
  });

  it("lists the case under the agent and in the decision queue", async () => {
    const cases = (await app.inject("/api/agents/cve-remediator/cases")).json();
    expect(cases.map((c: { workflowId: string }) => c.workflowId)).toEqual([CASE]);
    const queue = (await app.inject("/api/cases?needs=1")).json();
    expect(queue.cases.map((c: { workflowId: string }) => c.workflowId)).toContain(CASE);
  });

  it("starts remediateAdvisory for a GHSA id and refuses anything else", async () => {
    expect((await app.inject({ method: "POST", url: "/api/agents/cve-remediator/advisory", payload: { advisory: "x" } })).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: "/api/agents/cve-remediator/advisory", payload: { advisory: "GHSA-8cf7-32gw-wr3" } })).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: "/api/agents/cve-remediator/advisory", payload: {} })).statusCode).toBe(400);
    expect(temporal.start).not.toHaveBeenCalled();
    const res = await app.inject({ method: "POST", url: "/api/agents/cve-remediator/advisory", payload: { advisory: "GHSA-8cf7-32gw-wr33" } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ workflowId: "cve-advisory-ghsa-8cf7-32gw-wr33" });
    expect(temporal.start).toHaveBeenCalledWith("remediateAdvisory", "cve-remediator", "cve-advisory-ghsa-8cf7-32gw-wr33", { advisory: "GHSA-8cf7-32gw-wr33" });
  });

  it("an advisory run already going is opened, not started twice", async () => {
    const started = Object.assign(new Error("Workflow execution already started"), { name: "WorkflowExecutionAlreadyStartedError" });
    vi.mocked(temporal.start).mockRejectedValueOnce(started);
    const res = await app.inject({ method: "POST", url: "/api/agents/cve-remediator/advisory", payload: { advisory: "GHSA-8cf7-32gw-wr33" } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ workflowId: "cve-advisory-ghsa-8cf7-32gw-wr33", alreadyRunning: true });
    vi.mocked(temporal.start).mockRejectedValueOnce(new Error("temporal down"));
    expect((await app.inject({ method: "POST", url: "/api/agents/cve-remediator/advisory", payload: { advisory: "GHSA-8cf7-32gw-wr33" } })).statusCode).toBe(500);
  });

  it("refuses a cross-site advisory start", async () => {
    const res = await app.inject({ method: "POST", url: "/api/agents/cve-remediator/advisory", headers: { "sec-fetch-site": "cross-site" }, payload: { advisory: "GHSA-8cf7-32gw-wr33" } });
    expect(res.statusCode).toBe(403);
    expect(temporal.start).not.toHaveBeenCalled();
  });

  it("asks a case waiting on its pull request to re-check it", async () => {
    vi.mocked(temporal.signal).mockClear();
    const res = await app.inject({ method: "POST", url: `/api/cases/${CASE}/recheck`, payload: { reason: "The owners merged it" } });
    expect(res.statusCode).toBe(200);
    expect(temporal.signal).toHaveBeenCalledWith(CASE, "recheck", { reason: "The owners merged it (local-user)" });
    expect((await app.inject({ method: "POST", url: "/api/cases/research-1/recheck", payload: { reason: "x" } })).statusCode).toBe(400);
  });
});

describe("CVE demo sample", () => {
  it("is scenario 1 of the eval labels", () => {
    const labels = JSON.parse(readFileSync(new URL("../../../agents/technology/cve-remediator/evals/labels.json", import.meta.url), "utf8")) as Array<{ scenario: number; service: string; package: string; advisories: string[] }>;
    const s1 = labels.find((l) => l.scenario === 1)!;
    expect(CVE_SAMPLE).toEqual({ service: s1.service, package: s1.package, advisories: s1.advisories });
  });

  it("starts remediateVulnerability for the scenario 1 case, or opens the one already running", async () => {
    expect((await app.inject({ method: "POST", url: "/api/demo/cve-sample" })).statusCode).toBe(404);
    const res = await demo.inject({ method: "POST", url: "/api/demo/cve-sample" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ workflowId: "cve-svc-catalog-semver" });
    expect(temporal.start).toHaveBeenCalledWith("remediateVulnerability", "cve-remediator", "cve-svc-catalog-semver", { service: "svc-catalog", package: "semver", advisories: ["GHSA-c2qf-rxjj-qqgw"] });

    vi.mocked(temporal.start).mockClear();
    running = [{ workflowId: "cve-svc-catalog-semver", runId: "r2", type: "remediateVulnerability", status: "RUNNING", startTime: T(0) }];
    const again = await demo.inject({ method: "POST", url: "/api/demo/cve-sample" });
    expect(again.json()).toEqual({ workflowId: "cve-svc-catalog-semver" });
    expect(temporal.start).not.toHaveBeenCalled();
  });
});

describe("shared helpers on a CVE case state", () => {
  const cve = agentById("cve-remediator")!;

  it("credit the pull request to the approver and reminders to the merge-wait rule", () => {
    const approved = {
      ...waiting,
      stage: "waiting_merge",
      reviewer: "sec.lead",
      timeline: [...waiting.timeline, { name: "Approved", at: T(6), detail: "sec.lead", state: "done" }],
      toolCalls: [call("github:get_file_contents", T(2)), call("github:create_branch", T(7)), call("github:push_files", T(7)), call("github:create_pull_request", T(8)), call("github:add_issue_comment", T(40))],
    };
    const w = writesOf(approved, cve.writes);
    expect(w.map((x) => [x.label, x.by, x.who])).toEqual([
      ["Branch created", "person", "sec.lead"],
      ["Files pushed", "person", "sec.lead"],
      ["Pull request opened", "person", "sec.lead"],
      ["Reminder posted", "rule", undefined],
    ]);
    expect(w[0]!.why).toBe("Approved by sec.lead.");
    expect(w[3]!.why).toMatch(/reminder/i);
  });

  it("a pull request no rule held for a person is credited to the rules, and an escalation issue to the reviewer who escalated", () => {
    const auto = writesOf({ ...waiting, route: { needsPerson: false, reasons: [] }, toolCalls: [call("github:create_pull_request", T(8))] }, cve.writes);
    expect(auto[0]).toMatchObject({ by: "rule", why: expect.stringMatching(/^Within the approval rules/) });
    expect(auto[0]!.why).not.toMatch(/amount|invoice/i);
    const escalated = {
      ...waiting,
      status: "escalated",
      reviewer: "sec.lead",
      timeline: [...waiting.timeline, { name: "Escalated by reviewer", at: T(6), detail: "Owners should check the key type", state: "done" }],
      toolCalls: [call("github:create_issue", T(7))],
    };
    expect(writesOf(escalated, cve.writes)[0]).toMatchObject({ label: "Escalation issue opened", by: "person", who: "sec.lead", why: "Escalated by sec.lead." });
    const byRule = writesOf({ ...waiting, status: "escalated", route: undefined, toolCalls: [call("github:create_issue", T(7))] }, cve.writes);
    expect(byRule[0]).toMatchObject({ by: "rule", why: expect.stringMatching(/issue/) });
  });

  it("name each route reason, and fall back to neutral words for a reason with no label", () => {
    const r = personReasonsOf({ route: { needsPerson: true, reasons: ["code_change", "exposure_unknown", "citations_invalid", "something_new"] } }, cve);
    expect(r.map((x) => [x.kind, x.group, x.label])).toEqual([
      ["always", "policy", "A code change always needs a person"],
      ["always", "policy", "An unknown exposure always needs a person"],
      ["rule", "evidence", "The pull request did not cite valid findings"],
      ["rule", "policy", "Something new"],
    ]);
    // Escalated before any route, for example when the baseline already fails.
    const early = personReasonsOf({ status: "escalated", reasons: ["the baseline already fails on unchanged main"] }, cve);
    expect(early).toEqual([{ kind: "evidence", group: "evidence", label: "The agent handed the case to a person", rule: "the baseline already fails on unchanged main" }]);
  });

  it("say what an expired review means for this agent", () => {
    expect(deadlineOf(waiting, 7, cve.schedule?.onExpiry)?.onExpiry).toMatch(/no pull request is opened/);
  });

  it("summarize every finding without throwing, whatever its shape", () => {
    const s = evidenceSummaries({ ...waiting, findings: [...waiting.findings, { ref: "F5", source: "exposure verdict", args: {}, excerpt: "" }, { ref: "F6", source: "x", args: {}, excerpt: "{not json" }, { ref: "F7", source: "github:search_code", args: {}, excerpt: '{"matches":[{"path":"a"},{"path":"b"}]}' }] });
    expect(Object.keys(s)).toEqual(["F1", "F2", "F3", "F4", "F5", "F6", "F7"]);
    expect(s.F7!.body).toBe("1 record returned. It reads: matches: 2 items.");
    expect(s.F4!.body).toBe("unchanged main: passed, 14 tests");
    expect(s.F5!.body).toBe("The search returned nothing.");
  });
});
