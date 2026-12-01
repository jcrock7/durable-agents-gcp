import type { Item, Proposal } from "./schemas.js";

/** Everything the portal shows about a case (the caseState query). */
export interface CaseState {
  stage: "reading" | "proposing" | "awaiting_review" | "recording" | "done" | "failed";
  status: "approved" | "rejected" | "escalated" | "expired" | "blocked" | null;
  itemId: string;
  item?: Item;
  proposal?: Proposal & { version: number };
  route?: { needsPerson: boolean; reasons: string[] };
  decision?: { by: string; outcome: string; note?: string };
  timeline: Array<{ name: string; at: string; state: "done" | "now" | "failed"; detail?: string }>;
  usage: Array<{ step: string; costUsd: number; tokens?: number }>;
  sources: Array<{ id: number; label: string; ref: string }>;
  promptVersion?: string;
  skillVersions?: Record<string, string>;
}

export interface CaseResult {
  status: NonNullable<CaseState["status"]>;
  itemId: string;
  /** The outcome recorded, when one was. */
  outcome?: string;
}
