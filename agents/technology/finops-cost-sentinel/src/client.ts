// Typed helpers for starting and steering cases, for the API (apps/api), scripts and tests.
import type { Client, WorkflowHandle } from "@temporalio/client";
import { agentConfig } from "./agent.config.js";
import type { FollowUp, QuestionInput } from "./schemas.js";
import { askUpdate, caseStateQuery, reviewUpdate, type AskAck, type ReviewAck, type ReviewDecision } from "./signals.js";
import type { CaseState } from "./types.js";

export const WORKFLOW_TYPE = "answerCostQuestion";
/** Case ids are cost-<n>; the portal numbers them. */
export const CASE_PREFIX = "cost-";
export const caseWorkflowId = (n: number | string) => `${CASE_PREFIX}${n}`;

export function startCase(client: Client, input: QuestionInput, workflowId: string): Promise<WorkflowHandle> {
  return client.workflow.start(WORKFLOW_TYPE, { taskQueue: agentConfig.taskQueue, workflowId, args: [input] });
}

export function getCaseState(handle: WorkflowHandle): Promise<CaseState> {
  return handle.query(caseStateQuery);
}

/** Approve or reject the recommendations. Throws if the case isn't waiting for a decision. */
export function submitReview(handle: WorkflowHandle, decision: ReviewDecision): Promise<ReviewAck> {
  return handle.executeUpdate(reviewUpdate, { args: [decision] });
}

/** Ask a follow-up question. Throws if the case is no longer taking them. */
export function askFollowUp(handle: WorkflowHandle, followUp: FollowUp): Promise<AskAck> {
  return handle.executeUpdate(askUpdate, { args: [followUp] });
}
