import { defineQuery, defineUpdate } from "@temporalio/workflow";
import type { FollowUp } from "./schemas.js";
import type { CaseState } from "./types.js";

/** Everything the portal shows about a case. */
export const caseStateQuery = defineQuery<CaseState>("caseState");

export interface AskAck {
  accepted: true;
  /** Which question on the case this is (1 = the first question). */
  seq: number;
}

/**
 * A follow-up question on an open case ("break that down by environment"). An update rather than
 * a signal, so the caller hears at once whether the case is still taking questions.
 */
export const askUpdate = defineUpdate<AskAck, [FollowUp]>("ask");

// Approve or reject the recommendations: the shared "review" update from agent-kit.
export { reviewUpdate, type ReviewAck, type ReviewDecision } from "@agents/agent-kit/workflow";
