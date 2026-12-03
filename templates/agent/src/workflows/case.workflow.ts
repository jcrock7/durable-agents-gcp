import { ApplicationFailure, proxyActivities, setHandler, workflowInfo } from "@temporalio/workflow";
import { FailureType, MODEL_CALL_OPTIONS, ReviewGate, TOOL_CALL_OPTIONS, failureTypeOf } from "@agents/agent-kit/workflow";
import type { Activities } from "../activities.js";
import { agentConfig } from "../agent.config.js";
import { route } from "../route.js";
import { CaseInput, type Item, type Proposal } from "../schemas.js";
import { caseStateQuery } from "../signals.js";
import type { CaseResult, CaseState } from "../types.js";

// Deterministic orchestration only: every model and tool call is an activity.
const { proposeOutcome } = proxyActivities<Activities>(MODEL_CALL_OPTIONS);
const { readItem, recordDecision } = proxyActivities<Activities>(TOOL_CALL_OPTIONS);

const REVIEW_TIMEOUT = `${agentConfig.review.days} days` as const;

/**
 * Decide one item: read → propose → route → (review: approve, send back, escalate) → record.
 * Nothing is written unless the rules let the proposal through or a person approves it.
 */
export async function reviewStarterCase(rawInput: CaseInput): Promise<CaseResult> {
  // Invalid input must fail the run. Any other error thrown here would be treated as a bug in the
  // workflow code, and Temporal would retry the workflow task until the code is fixed.
  const parsed = CaseInput.safeParse(rawInput);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ");
    throw ApplicationFailure.nonRetryable(`invalid input: ${problems}`, "InvalidInput");
  }
  const { itemId } = parsed.data;
  const caseId = workflowInfo().workflowId;

  const state: CaseState = { stage: "reading", status: null, itemId, ref: itemId, timeline: [], usage: [], sources: [], toolCalls: [] };
  setHandler(caseStateQuery, () => state);
  const review = new ReviewGate({ allowEscalate: true });

  function step(name: string, detail?: string, s: "done" | "now" | "failed" = "done") {
    const last = state.timeline.at(-1);
    if (last?.state === "now") last.state = "done";
    state.timeline.push({ name, at: new Date().toISOString(), state: s, ...(detail ? { detail } : {}) });
  }
  function finish(status: CaseResult["status"], outcome?: string): CaseResult {
    state.stage = "done";
    state.status = status;
    step(`Finished: ${status}`);
    return { status, itemId, ...(outcome ? { outcome } : {}) };
  }
  async function propose(item: Item, revision?: { feedback: string; previous: Proposal }): Promise<Proposal> {
    state.stage = "proposing";
    const version = (state.proposal?.version ?? 0) + 1;
    const result = await proposeOutcome({ item, ...(revision ? { revision } : {}) });
    state.proposal = { ...result.proposal, version };
    state.usage.push({ step: `Propose (version ${version})`, costUsd: result.costUsd });
    state.promptVersion = result.promptVersion;
    state.skillVersions = result.skillVersions;
    state.route = route(item, result.proposal);
    step(revision ? "Revise proposal" : "Propose", `version ${version}: ${result.proposal.outcome}`);
    return result.proposal;
  }
  async function record(proposal: Proposal, by: string, note?: string): Promise<CaseResult> {
    state.stage = "recording";
    state.decision = { by, outcome: proposal.outcome, ...(note ? { note } : {}) };
    const { repeated, calls } = await recordDecision({ caseId, itemId, outcome: proposal.outcome, ...(note ? { note } : {}) });
    state.toolCalls.push(...calls);
    step("Record decision", repeated ? `${proposal.outcome} (already recorded)` : proposal.outcome);
    return finish(proposal.outcome, proposal.outcome);
  }

  try {
    // 1. Read the item.
    const { item, calls } = await readItem({ itemId });
    state.toolCalls.push(...calls);
    state.item = item;
    state.sources = [{ id: 1, label: `${item.id}, read with get_item`, ref: item.id }];
    step("Read item", item.id);

    // 2. Propose, and 3. route: the rules decide whether a person must approve.
    let proposal = await propose(item);
    step("Route", state.route!.needsPerson ? `needs a person: ${state.route!.reasons.join(", ")}` : "no person needed");
    if (!state.route!.needsPerson) return await record(proposal, "rules", proposal.rationale);

    // 4. Review: approve, send back with feedback for another proposal, or escalate.
    let sentBack = 0;
    for (;;) {
      state.stage = "awaiting_review";
      step("Waiting for approval", `version ${state.proposal!.version}`, "now");
      const decision = await review.wait(state.proposal!.version, REVIEW_TIMEOUT);
      if (!decision) {
        step("Expired", `no review within ${REVIEW_TIMEOUT}`);
        return finish("expired");
      }
      const by = decision.reviewer ?? "reviewer";
      state.reviewer = by;
      if (decision.escalate) {
        state.decision = { by, outcome: "escalated", note: decision.escalate.note };
        step("Escalated by reviewer", decision.escalate.note);
        return finish("escalated");
      }
      if (decision.approved) {
        step("Approved", by);
        // The recorded note carries the rationale and who approved it, with their reason if they gave one.
        return await record(proposal, by, `${proposal.rationale}\nApproved by ${by}${decision.feedback ? `: ${decision.feedback}` : ""}`);
      }
      const feedback = decision.feedback ?? "";
      step("Sent back", feedback);
      sentBack += 1;
      if (sentBack > agentConfig.review.maxRevisions) {
        state.decision = { by, outcome: "escalated", note: `sent back ${sentBack} times` };
        step("Escalated", `sent back ${sentBack} times`);
        return finish("escalated");
      }
      proposal = await propose(item, { feedback, previous: proposal });
    }
  } catch (error) {
    // A guardrail block is an answer, not a crash: end the case with the reason and write nothing.
    if (failureTypeOf(error) === FailureType.GuardrailBlocked) {
      const e = error as Error & { cause?: Error };
      step("Blocked", e.cause?.message ?? e.message);
      return finish("blocked");
    }
    state.stage = "failed";
    // An activity's failure wraps the error it threw: show that one, not "Activity task failed".
    const e = error as Error & { cause?: Error };
    step("Failed", error instanceof Error ? (e.cause?.message ?? e.message) : String(error), "failed");
    throw error;
  }
}
