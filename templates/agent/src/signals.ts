import { defineQuery } from "@temporalio/workflow";
import type { CaseState } from "./types.js";

/** Everything the portal shows about a case. */
export const caseStateQuery = defineQuery<CaseState>("caseState");

// Approve, send back or escalate the proposal: the shared "review" update from agent-kit.
export { reviewUpdate, type ReviewAck, type ReviewDecision } from "@agents/agent-kit/workflow";
