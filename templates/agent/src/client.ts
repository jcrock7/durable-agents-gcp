// Typed helpers for starting and steering cases, for the API (apps/api), scripts and tests.
import type { Client, WorkflowHandle } from "@temporalio/client";
import { agentConfig } from "./agent.config.js";
import type { CaseInput } from "./schemas.js";
import { caseStateQuery, reviewUpdate, type ReviewAck, type ReviewDecision } from "./signals.js";
import type { CaseState } from "./types.js";
import type { reviewStarterCase } from "./workflows/case.workflow.js";

export type CaseHandle = WorkflowHandle<typeof reviewStarterCase>;

export function startStarterCase(client: Client, input: CaseInput, workflowId?: string): Promise<CaseHandle> {
  return client.workflow.start<typeof reviewStarterCase>(agentConfig.workflowType, {
    taskQueue: agentConfig.taskQueue,
    workflowId: workflowId ?? `${agentConfig.casePrefix}${Date.now().toString(36)}`,
    args: [input],
  });
}

export function getCaseState(handle: WorkflowHandle): Promise<CaseState> {
  return handle.query(caseStateQuery);
}

/** Approve, send back with feedback, or escalate. Throws if the case isn't waiting for review. */
export function submitReview(handle: WorkflowHandle, decision: ReviewDecision): Promise<ReviewAck> {
  return handle.executeUpdate(reviewUpdate, { args: [decision] });
}
