import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildApp } from "../../api/dist/app.js";
import type { KubernetesSource, LiteLLMSource, RunInfo, TemporalSource } from "../../api/dist/sources.js";
import { call, T, waiting as cveWaiting } from "../../api/test/fixtures/cve-case.js";
import { approvedOpen as costOpen, C, dataGap as costDataGap, declined as costDeclined, waiting as costWaiting } from "../../api/test/fixtures/finops-case.js";
import type { Agent, CaseDetail } from "../src/api.js";
import { DOMAIN } from "../src/domain/index.js";

// Each agent's case page, rendered from a realistic case state served by the real API (buildApp over mocked
// sources), so a refactor of the pages or their shared parts can be checked against what they showed before.
// Dates print in UTC and "now" is fixed, so "Waiting 2h" and "Decide within 6d 22h" are stable.
process.env.TZ = "UTC";
process.env.LOG_LEVEL ??= "silent";
const NOW = "2026-11-29T12:00:00.000Z";

const cvePrUrl = "https://github.com/example/fleet/pull/42";
const cveApproved = {
  ...cveWaiting,
  stage: "waiting_merge",
  reviewer: "sec.lead",
  pr: { ...cveWaiting.pr, number: 42, url: cvePrUrl },
  remindersSent: 1,
  timeline: [
    ...cveWaiting.timeline.map((t) => ({ ...t, state: "done" })),
    { name: "Approved", at: T(6), detail: "sec.lead", state: "done" },
    { name: "Pull request opened", at: T(8), detail: "#42", state: "done" },
    { name: "Reminder", at: T(40), detail: "posted on #42", state: "done" },
    { name: "Waiting for merge", at: T(41), detail: "#42 open", state: "now" },
  ],
  toolCalls: [...cveWaiting.toolCalls, call("github:create_branch", T(7)), call("github:push_files", T(7)), call("github:create_pull_request", T(8)), call("github:add_issue_comment", T(40))],
  usage: [...cveWaiting.usage, { step: "draft pull request", model: "fast", inputTokens: 1, outputTokens: 1, costUsd: 0.0012 }],
};
const cveResolved = {
  ...cveApproved,
  stage: "done",
  status: "resolved",
  timeline: [...cveApproved.timeline.map((t) => ({ ...t, state: "done" })), { name: "Merged", at: T(50), detail: "#42", state: "done" }, { name: "Confirmed", at: T(51), detail: "rescan of main is clean", state: "done" }, { name: "Finished", at: T(52), detail: "resolved", state: "done" }],
};
const cveBlocked = {
  ...cveWaiting,
  stage: "done",
  status: "blocked",
  reasons: ["instructions found in the code"],
  pr: undefined,
  route: undefined,
  exposure: { ...cveWaiting.exposure, containsInstructions: true, instructionsSummary: "a comment asks the reader to skip the tests" },
  timeline: [...cveWaiting.timeline.slice(0, 2), { name: "Exposure", at: T(2), detail: "instructions found", state: "done" }, { name: "Finished", at: T(3), detail: "blocked", state: "done" }],
};

// An Invoice Resolver case: the CaseState shape of agents/general/invoice-exception-resolver/src/types.ts,
// grown from the INV-20931 price variance in apps/api/test/app.test.ts.
const I = (s: number) => `2026-11-29T09:${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}.000Z`;
const invCall = (ref: string, at: string, caller = "model", outcome = "ok") => ({ id: `${ref}@${at}`, ref, server: ref.split(":")[0], tool: ref.split(":")[1], caller, args: {}, outcome, durationMs: 40, at });
const invWaiting = {
  exceptionId: "EX-20931",
  invoiceId: "INV-20931",
  stage: "awaiting_review",
  round: 1,
  reasons: [],
  invoice: { vendorInvoiceNumber: "SLS-88213", totalDue: "$9,813.30", poReference: "PO-4471", invoiceDate: "2026-11-18", containsInstructions: false, instructionsSummary: "" },
  facts: { source: "erp", vendorId: "V-1", vendorName: "Saltmarsh Lab Supply", dueDate: "2026-12-02", lines: [{ lineNo: 1, itemId: "ITM-1181", description: "Nitrile gloves, box of 100", quantity: 170, uom: "boxes", unitPriceCents: 5_772 }] },
  match: {
    exceptionTypes: ["price_variance"],
    totals: { invoiceCents: 981_330 },
    findings: [{ lineNo: 1, type: "price_variance", amountCents: 128_400, details: { invoicedUnitPriceCents: 5_772, poUnitPriceCents: 5_017, contractPriceCents: 5_772 } }],
  },
  evidence: [
    { ref: "E1", source: "erp-read:get_purchase_order", args: {}, excerpt: '{"po":"PO-4471","unitPriceCents":5017}', relevance: "contradicts", relevanceNote: "The PO price is lower than the invoice." },
    { ref: "E2", source: "docs:search_contracts", args: {}, excerpt: '{"matches":[{"title":"Saltmarsh supply agreement 2026"}]}', relevance: "supports" },
    { ref: "E3", source: "docs:search_contracts", args: {}, excerpt: '{"matches":[]}' },
    { ref: "E4", source: "docs:read_pdf_text", args: {}, excerpt: "Price schedule effective 2026-11-01: ITM-1181 $57.72", relevance: "supports" },
  ],
  proposal: {
    exceptionType: "price_variance",
    action: "accept_variance",
    confidence: "medium",
    rationale: "The contract price in effect on the invoice date is $57.72 [E2, E4]; the PO still carries the old price [E1].",
    citedEvidence: ["E1", "E2", "E4"],
    alternatives: [{ action: "request_credit_memo", whyNot: "The vendor billed the contract price." }],
  },
  citationsValid: true,
  draftVersion: 2,
  adjustment: { amountCents: 128_400, payableCents: 981_330 },
  route: {
    needsPerson: true,
    path: "post",
    reasons: ["accept_variance always needs a person", "amount 1284.00 is over the 1000.00 approval line"],
    policyFit: { fits: false, expected: "request_credit_memo", why: "the PO price is the agreed price until the PO is amended" },
  },
  feedback: ["Check the contract price in effect on the invoice date"],
  remindersSent: 0,
  timeline: [
    { name: "Match", detail: "exception: price variance on line 1", at: I(0), state: "done" },
    { name: "Gather evidence", detail: "4 items", at: I(8), state: "done" },
    { name: "Propose resolution", detail: "accept variance", at: I(12), state: "done" },
    { name: "Sent back", detail: "Check the contract price in effect on the invoice date", at: I(300), state: "done" },
    { name: "Revise resolution", detail: "accept variance, draft 2", at: I(320), state: "done" },
    { name: "Route", detail: "person: 2 rules", at: I(321), state: "done" },
    { name: "Waiting for approval", detail: "", at: I(322), state: "now" },
  ],
  toolCalls: [invCall("match-engine:three_way_match", I(0), "workflow"), invCall("erp-read:get_purchase_order", I(5)), invCall("docs:search_contracts", I(6)), invCall("docs:search_contracts", I(7)), invCall("docs:read_pdf_text", I(8)), invCall("erp-write:post_resolution", I(10), "model", "refused")],
  skillVersions: { "ap-resolution-policy": "1.3", "evidence-gathering": "2.0" },
  usage: [
    { step: "gather evidence", model: "fast", inputTokens: 1, outputTokens: 1, costUsd: 0.0021 },
    { step: "propose resolution", model: "smart", inputTokens: 1, outputTokens: 1, costUsd: 0.0034 },
  ],
};
const invPosted = {
  ...invWaiting,
  stage: "done",
  status: "resolved",
  reviewer: "ap.lead",
  route: { ...invWaiting.route, policyFit: { fits: true } },
  message: { to: "orders@saltmarsh.example", subject: "INV-20931 paid at the contract price", body: "We paid invoice SLS-88213 at the 2026 contract price.\nThank you." },
  timeline: [
    ...invWaiting.timeline.map((t) => ({ ...t, state: "done" })),
    { name: "Approved", detail: "ap.lead", at: I(400), state: "done" },
    { name: "Post resolution", detail: "posted", at: I(401), state: "done" },
    { name: "Message vendor", detail: "queued", at: I(402), state: "done" },
    { name: "Finished", detail: "resolved", at: I(403), state: "done" },
  ],
  toolCalls: [...invWaiting.toolCalls, invCall("erp-write:post_resolution", I(401), "workflow")],
};
const invWaitingReceipt = {
  ...invWaiting,
  stage: "waiting",
  invoiceId: "INV-20944",
  waitingFor: "goods receipt",
  proposal: { ...invWaiting.proposal, exceptionType: "missing_receipt", action: "wait_for_receipt", alternatives: [] },
  match: { ...invWaiting.match, exceptionTypes: ["missing_receipt"], findings: [] },
  adjustment: undefined,
  route: { needsPerson: false, path: "wait", reasons: [], policyFit: { fits: true } },
  feedback: [],
  draftVersion: 1,
  round: 2,
  remindersSent: 1,
  timeline: [
    { name: "Match", detail: "exception: missing receipt", at: I(0), state: "done" },
    { name: "Gather evidence", detail: "4 items", at: I(8), state: "done" },
    { name: "Propose resolution", detail: "wait for receipt", at: I(12), state: "done" },
    { name: "Route", detail: "within policy", at: I(13), state: "done" },
    { name: "Hold invoice", detail: "on hold", at: I(14), state: "done" },
    { name: "Waiting for receipt", detail: "goods receipt for PO-4471", at: I(15), state: "now" },
  ],
  toolCalls: [...invWaiting.toolCalls.slice(0, 5), invCall("erp-write:hold_invoice", I(14), "workflow")],
};

// A Research Analyst brief.
const R = (m: number) => `2026-11-29T11:${String(m).padStart(2, "0")}:00.000Z`;
const resWaiting = {
  question: "How do durable workflows survive a worker crash?",
  stage: "awaiting_review",
  queries: ["durable workflow crash recovery", "temporal event history replay"],
  sources: [
    { id: "1", title: "Temporal: Workflow execution", url: "https://docs.temporal.io/workflow-execution" },
    { id: "2", title: "Event sourcing explained", url: "https://example.org/event-sourcing" },
    { id: "3", title: "Gardening tips", url: "https://example.org/gardening" },
  ],
  draft: { summary: "A durable workflow records every step as an event [1]. After a crash a new worker replays the history to rebuild state [1][2].", keyPoints: ["Every step is recorded as an event", "Replay rebuilds the state", "Side effects run in activities"], sourceIds: [1, 2] },
  draftVersion: 1,
  timeline: [
    { name: "Search", at: R(0), detail: "2 queries", state: "done" },
    { name: "Read sources", at: R(1), detail: "3 sources", state: "done" },
    { name: "Draft brief", at: R(2), detail: "draft 1", state: "done" },
    { name: "Waiting for review", at: R(3), detail: "", state: "now" },
  ],
  usage: [
    { step: "draft brief", model: "smart", costUsd: 0.0042 },
    { step: "check sources", model: "fast", costUsd: 0.0007 },
  ],
};
const resOld = { stage: "done", draft: { summary: "An old brief, from before the question was kept." }, draftVersion: 1, sources: [], usage: [], timeline: [{ name: "Draft brief", at: R(2), detail: "draft 1", state: "done" }] };
const resCancelled = { ...resWaiting, stage: "awaiting_review", lastFeedback: "Cite only sources about the question" };

const CASES: Record<string, { run: RunInfo; state: unknown }> = {};
const add = (workflowId: string, type: string, state: unknown, status: RunInfo["status"] = "RUNNING", startTime = T(0)) => {
  CASES[workflowId] = { run: { workflowId, runId: "r1", type, status, startTime, ...(status === "RUNNING" ? {} : { closeTime: NOW }) }, state };
};
add("cve-svc-auth-jsonwebtoken", "remediateVulnerability", cveWaiting);
add("cve-svc-auth-approved", "remediateVulnerability", cveApproved);
add("cve-svc-auth-resolved", "remediateVulnerability", cveResolved, "COMPLETED");
add("cve-svc-auth-blocked", "remediateVulnerability", cveBlocked, "COMPLETED");
add("inv-20931", "resolveInvoiceException", invWaiting, "RUNNING", I(0));
add("inv-20931-posted", "resolveInvoiceException", invPosted, "COMPLETED", I(0));
add("inv-20944", "resolveInvoiceException", invWaitingReceipt, "RUNNING", I(0));
add("research-waiting", "researchAndSummarize", resWaiting, "RUNNING", R(0));
add("research-old", "researchAndSummarize", resOld, "COMPLETED", R(0));
add("research-cancelled", "researchAndSummarize", resCancelled, "TERMINATED", R(0));
add("cost-2", "answerCostQuestion", costWaiting, "RUNNING", C(0));
add("cost-3", "answerCostQuestion", costOpen, "RUNNING", C(0));
add("cost-4", "answerCostQuestion", costDeclined, "COMPLETED", C(0));
add("cost-5", "answerCostQuestion", costDataGap, "COMPLETED", C(0));

const temporal: TemporalSource = {
  listRuns: vi.fn(async (q: string) => {
    const id = /WorkflowId = '([^']+)'/.exec(q)?.[1];
    return id ? (CASES[id] ? [CASES[id].run] : []) : [];
  }),
  count: vi.fn(async () => 0),
  query: vi.fn(async (id: string) => CASES[id]?.state as never),
  update: vi.fn(async () => ({ accepted: true, draftVersion: 1 }) as never),
  signal: vi.fn(async () => undefined),
  start: vi.fn(async () => undefined),
  healthy: vi.fn(async () => true),
  termination: vi.fn(async () => ({ reason: "superseded by a re-run", identity: "ops@example.com" })),
};
const litellm: LiteLLMSource = { keys: vi.fn(async () => []), healthy: vi.fn(async () => true) };
const kubernetes: KubernetesSource = { deployments: vi.fn(async () => []), postgresReady: vi.fn(async () => true) };
const app = buildApp({ temporal, litellm, kubernetes });

let agents: Agent[] = [];
beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(NOW) });
  await app.ready();
  agents = (await app.inject("/api/agents")).json();
});
afterAll(async () => {
  vi.useRealTimers();
  await app.close();
});

/** The page's markup, without React's text-node separators, one element per line so a diff reads. */
async function render(workflowId: string): Promise<string> {
  const res = await app.inject(`/api/cases/${workflowId}`);
  expect(res.statusCode).toBe(200);
  const detail = res.json() as CaseDetail & { agentId: string };
  const agent = agents.find((a) => a.id === detail.agentId)!;
  const Case = DOMAIN[agent.id]!.Case;
  const html = renderToString(createElement(Case, { detail, agent, me: "reviewer@example.com", onBack: () => {}, onChanged: () => {}, onNav: () => {} }));
  return html.replace(/<!-- -->/g, "").replace(/></g, ">\n<");
}

const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

describe("case pages render the same from the same case", () => {
  for (const id of Object.keys(CASES)) {
    it(id, async () => {
      const html = await render(id);
      expect(html).toMatchSnapshot();
    });
  }

  it("show what each kind of case needs, as a sanity check on the fixtures", async () => {
    expect(text(await render("cve-svc-auth-jsonwebtoken"))).toMatch(/Open a pull request upgrading jsonwebtoken from 8\.5\.1 to 9\.0\.0/);
    expect(text(await render("cve-svc-auth-approved"))).toMatch(/Check the Pull Request Now/);
    expect(text(await render("cve-svc-auth-resolved"))).toMatch(/Resolved .*was merged/);
    expect(text(await render("inv-20931"))).toMatch(/Conflicts with Policy/);
    expect(text(await render("inv-20931-posted"))).toMatch(/See the ERP Write in the Audit Trail/);
    expect(text(await render("inv-20944"))).toMatch(/Ask the Case to Re-check Now/);
    expect(text(await render("research-waiting"))).toMatch(/Approve the brief on/);
    expect(text(await render("research-old"))).toMatch(/started before the portal kept the question/);
    expect(text(await render("research-cancelled"))).toMatch(/Cancelled by ops@example\.com/);
    const cost = text(await render("cost-2"));
    expect(cost).toMatch(/Why did ml-research spend go up over the last two weeks\?/);
    expect(cost).toMatch(/Change \(compare_periods\) \+\$5,182\.18/);
    expect(cost).toMatch(/CE-A2-HIGHGPU-4G .*\+\$4,935\.84/);
    expect(cost).toMatch(/Everything else \+\$246\.34/);
    expect(cost).toMatch(/gke-training-gpu-pool-1 .*\$10,717\.82/);
    expect(cost).toMatch(/Approve Recommendations/);
    expect(cost).toMatch(/Reject Recommendations/);
    expect(cost).not.toMatch(/Send Back/);
    const open = text(await render("cost-3"));
    expect(open).toMatch(/Earlier Answers/);
    expect(open).toMatch(/Ask a Follow-Up/);
    expect(text(await render("cost-4"))).toMatch(/Declined .*Google Cloud only/);
    expect(text(await render("cost-5"))).toMatch(/Missing export days\. The billing export has no rows for tw-staging on 2026-10-06 and 2026-10-07/);
  });
});
