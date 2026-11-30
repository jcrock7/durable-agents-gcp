import type { ToolCallRecord } from "@agents/agent-kit";
import type { Breakdown, Scope } from "./analysis.js";
import type { Cause } from "./schemas.js";

export type { ToolCallRecord };
export type { Breakdown, BreakdownRow, Filter, Scope } from "./analysis.js";

/** One tool result the answer may cite. */
export interface Evidence {
  ref: string;
  /** server:tool */
  source: string;
  args: Record<string, unknown>;
  excerpt: string;
  /** compare_periods results, parsed, so reconciliation and the portal use the tool's own figures. */
  breakdown?: Breakdown;
}

export interface Usage {
  step: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  costUsd?: number;
}

/** What the deterministic data checks found (step 3). */
export interface DataFindings {
  /** Days the export is missing inside the question's periods, per project. */
  missing: Array<{ subAccountId: string; days: string[]; period: "current" | "comparison" }>;
  /** Estimated cost of the missing days (the project's average day in that period, times the days). */
  gapCents: number;
  /** Change from credits, adjustments and tax rather than usage. */
  nonUsageDeltaCents: number;
  gapShare: number;
  nonUsageShare: number;
}

export interface Driver {
  rank: number;
  key: string;
  dimension: string;
  currentCents: number;
  comparisonCents: number;
  deltaCents: number;
  cause: Cause;
  evidenceRefs: string[];
  note: string;
  owner?: { team: string; contact: string };
}

export interface Answer {
  seq: number;
  question: string;
  asker?: string;
  scope: Scope;
  /** Plain notes on how the scope was read (defaults, clipping). */
  scopeNotes: string[];
  headline: { currentCents: number; comparisonCents: number; deltaCents: number; flat: boolean };
  /** The answer text with amounts filled in from the tools. */
  text: string;
  cause: Cause;
  primaryRef?: string;
  dimension?: string;
  drivers: Driver[];
  otherCents: number;
  reconciled: boolean;
  reconcileProblems: string[];
  caveats: string[];
  dataFindings?: DataFindings;
  citedEvidence: string[];
}

export type RecommendationType = "stop_idle" | "rightsize" | "schedule_hours";

export interface Recommendation {
  id?: number;
  type: RecommendationType;
  resourceId: string;
  resourceName: string;
  subAccountId: string;
  team?: string;
  monthlySavingCents: number;
  basis: string;
  rationale: string;
  evidenceRefs: string[];
  /** For rightsizing: the machine type now and the one proposed. */
  change?: { from: string; to: string };
  status: "proposed" | "approved" | "rejected" | "expired";
  decidedBy?: string;
}

export type Stage =
  | "opening_change_request"
  | "scoping"
  | "measuring"
  | "checking_data"
  | "investigating"
  | "explaining"
  | "scanning_waste"
  | "awaiting_review"
  | "recording"
  | "open_for_follow_up"
  | "done";

export type CaseStatus =
  | "answered"
  | "answered_with_recommendations"
  | "recommendations_rejected"
  | "recommendations_expired"
  | "unreconciled"
  | "declined"
  | "blocked";

export interface TimelineStep {
  name: string;
  at: string;
  detail: string;
  state: "done" | "now" | "error";
  narration?: string;
}

/** Everything the portal's case view shows (query caseState). */
export interface CaseState {
  question: string;
  asker?: string;
  stage: Stage;
  status?: CaseStatus;
  reasons: string[];
  scope?: Scope;
  /** The latest answer; earlier ones (before follow-ups) are in `answers`. */
  answer?: Answer;
  answers: Answer[];
  evidence: Evidence[];
  recommendations: Recommendation[];
  droppedRecommendations: Array<{ resourceId: string; reason: string }>;
  followUps: Array<{ question: string; asker?: string; at: string }>;
  /** When the case stops taking follow-ups. */
  openUntil?: string;
  draftVersion: number;
  /** The pull request carrying approved changes (M6), or why none was opened. */
  changeRequests: Array<{ opened: boolean; number?: number; url?: string; branch: string; path: string; recommendationIds: number[]; reason?: string }>;
  reviewer?: string;
  reviewNote?: string;
  timeline: TimelineStep[];
  toolCalls: ToolCallRecord[];
  skillVersions: Record<string, string>;
  usage: Usage[];
  promptVersion: string;
}

export interface CaseResult {
  question: string;
  status: CaseStatus;
  reasons: string[];
  cause?: Cause;
  topDriver?: { dimension?: string; key: string; deltaCents: number };
  deltaCents?: number;
  reconciled?: boolean;
  recommendations: Array<Pick<Recommendation, "type" | "resourceId" | "monthlySavingCents" | "status">>;
  answers: number;
  humanTouches: number;
  citedEvidence: string[];
  toolCalls: number;
  usage: Usage[];
  skillVersions: Record<string, string>;
  promptVersion: string;
}
