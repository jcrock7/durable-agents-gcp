import type { ToolCallRecord } from "@agents/agent-kit";
import type { Item, Proposal } from "./schemas.js";

export type { ToolCallRecord };

/** Everything the portal shows about a case (the caseState query). */
export interface CaseState {
  stage: "reading" | "proposing" | "awaiting_review" | "recording" | "done" | "failed";
  status: "approved" | "rejected" | "escalated" | "expired" | "blocked" | null;
  itemId: string;
  /** The case's reference in the portal: the item it decides. */
  ref: string;
  item?: Item;
  proposal?: Proposal & { version: number };
  route?: { needsPerson: boolean; reasons: string[] };
  decision?: { by: string; outcome: string; note?: string };
  /** The person who last approved, sent back or escalated the proposal (the portal reads the approver here). */
  reviewer?: string;
  timeline: Array<{ name: string; at: string; state: "done" | "now" | "failed"; detail?: string }>;
  usage: Array<{ step: string; costUsd: number; tokens?: number }>;
  sources: Array<{ id: number; label: string; ref: string }>;
  /** Every MCP tool call the case made, in order (ADR-0020): the portal's audit trail. */
  toolCalls: ToolCallRecord[];
  promptVersion?: string;
  skillVersions?: Record<string, string>;
}

export interface CaseResult {
  status: NonNullable<CaseState["status"]>;
  itemId: string;
  /** The outcome recorded, when one was. */
  outcome?: string;
}
