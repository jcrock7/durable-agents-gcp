// The Cost Sentinel's case facts the browser must not work out itself: the latest answer and the ones
// before it, its drivers and the "everything else" row, the data findings, the recommendations and
// their saving, each evidence item in plain words, and whether the case still takes follow-up
// questions. Read from the case state (agents/technology/finops-cost-sentinel/src/types.ts). Money
// stays in integer cents, as the tools returned it.
import { agentConfig } from "@agents/finops-cost-sentinel/config";
import { writesOf, type WriteRecord } from "./decision.js";
import { agentById, type WriteTool } from "./registry.js";
import type { TemporalSource } from "./sources.js";

type AnyState = Record<string, any>;

export interface FinopsEvidence {
  ref: string;
  /** server:tool */
  source: string;
  title: string;
  body: string;
  /** The latest answer cites it. */
  cited: boolean;
}

export interface FinopsCase {
  question: string;
  asker?: string;
  /** The latest answer (state.answer), as recorded. */
  answer?: AnyState;
  /** Answers before the latest, oldest first: there were follow-up questions. */
  earlier: AnyState[];
  recommendations: AnyState[];
  droppedRecommendations: Array<{ resourceId: string; reason: string }>;
  /** M6: the pull request carrying approved changes, or why none was opened. */
  changeRequests: Array<{ opened: boolean; number?: number; url?: string; path: string; reason?: string }>;
  /** Monthly saving of the recommendations still waiting for a decision, and of all of them. */
  proposedSavingCents: number;
  totalSavingCents: number;
  evidence: FinopsEvidence[];
  followUps: Array<{ question: string; asker?: string; at: string }>;
  /** When the case stops taking follow-up questions; set only while it takes them. */
  openUntil?: string;
  /** The case takes a follow-up question now. */
  canAsk: boolean;
  followUpsLeft: number;
  followUpLimit: number;
}

const usd = (cents: number, signed = false) => {
  const abs = Math.abs(Math.round(cents));
  const text = `$${Math.floor(abs / 100).toLocaleString("en-US")}.${String(abs % 100).padStart(2, "0")}`;
  return !signed || cents === 0 ? text : `${cents > 0 ? "+" : "−"}${text}`;
};
const period = (p: AnyState | undefined) => (p?.start && p?.end ? `${p.start} to ${p.end}` : undefined);
/** A breakdown dimension in words: "sub_account" → "project", "sku" → "SKU". */
export const dimensionLabel = (d: string) => (d === "sku" ? "SKU" : d === "sub_account" ? "project" : d.replace(/_/g, " "));

/** One evidence item in plain words: a breakdown by its totals, anything else by its tool and arguments. */
export function finopsEvidenceOf(e: AnyState, cited: Set<string>): FinopsEvidence {
  const ref = String(e.ref);
  const source = String(e.source ?? "");
  const tool = source.split(":")[1] ?? source;
  const b = e.breakdown as AnyState | undefined;
  if (b && typeof b.totalCurrentCents === "number") {
    const scope = b.scope ?? {};
    const filters = (scope.filters ?? []).map((f: AnyState) => `${dimensionLabel(String(f.dimension))} ${f.value}`).join(", ");
    const rows: AnyState[] = (b.rows ?? []).filter((r: AnyState) => r.key !== "(other)");
    const top = [...rows].sort((x, y) => Math.abs(y.deltaCents) - Math.abs(x.deltaCents))[0];
    const against = typeof b.totalComparisonCents === "number" && scope.comparison ? ` against ${usd(b.totalComparisonCents)} (${period(scope.comparison)}), a change of ${usd(b.totalDeltaCents, true)}` : "";
    return {
      ref,
      source,
      cited: cited.has(ref),
      title: b.dimension ? `Spend by ${dimensionLabel(String(b.dimension))}` : "Total spend",
      body:
        `${scope.metric ?? "Cost"} ${usd(b.totalCurrentCents)} (${period(scope.current) ?? "the period"})${against}${filters ? `, for ${filters}` : ""}.` +
        (b.dimension && top ? ` ${rows.length} ${rows.length === 1 ? "key" : "keys"}; the largest change is ${top.key} at ${usd(top.deltaCents, true)}.` : ""),
    };
  }
  const args = Object.entries((e.args ?? {}) as Record<string, unknown>)
    .filter(([, v]) => v != null && v !== "" && typeof v !== "object")
    .slice(0, 4)
    .map(([k, v]) => `${k.replace(/_/g, " ")} ${String(v)}`)
    .join(", ");
  const raw = String(e.excerpt ?? "").trim();
  return {
    ref,
    source,
    cited: cited.has(ref),
    title: tool.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase()),
    body: raw === "(no rows)" || !raw ? `The query returned no rows${args ? ` (${args})` : ""}.` : `Query result${args ? ` for ${args}` : ""}. Open the raw output for the rows.`,
  };
}

export function finopsOf(state: AnyState | undefined): FinopsCase | undefined {
  if (!state || typeof state.question !== "string") return undefined;
  const answers: AnyState[] = Array.isArray(state.answers) ? state.answers : [];
  const answer: AnyState | undefined = state.answer ?? answers.at(-1);
  const earlier = answer ? answers.filter((a) => a !== answer && a.seq !== answer.seq) : answers;
  const recommendations: AnyState[] = Array.isArray(state.recommendations) ? state.recommendations : [];
  const cited = new Set<string>((answer?.citedEvidence ?? []).map(String));
  const followUps: AnyState[] = Array.isArray(state.followUps) ? state.followUps : [];
  const limit = agentConfig.limits.followUps;
  const open = state.stage === "open_for_follow_up";
  const sum = (rs: AnyState[]) => rs.reduce((s, r) => s + (Number(r.monthlySavingCents) || 0), 0);
  return {
    question: state.question,
    ...(state.asker ? { asker: String(state.asker) } : {}),
    ...(answer ? { answer } : {}),
    earlier,
    recommendations,
    droppedRecommendations: Array.isArray(state.droppedRecommendations) ? state.droppedRecommendations : [],
    changeRequests: (Array.isArray(state.changeRequests) ? state.changeRequests : []).map((c: AnyState) => ({
      opened: c.opened === true,
      ...(typeof c.number === "number" ? { number: c.number } : {}),
      ...(typeof c.url === "string" && /^https:\/\/github\.com\//.test(c.url) ? { url: c.url } : {}),
      path: String(c.path ?? ""),
      ...(c.reason ? { reason: String(c.reason) } : {}),
    })),
    proposedSavingCents: sum(recommendations.filter((r) => r.status === "proposed")),
    totalSavingCents: sum(recommendations),
    evidence: (Array.isArray(state.evidence) ? state.evidence : []).map((e: AnyState) => finopsEvidenceOf(e, cited)),
    followUps: followUps.map((f) => ({ question: String(f.question), ...(f.asker ? { asker: String(f.asker) } : {}), at: String(f.at) })),
    ...(open && state.openUntil ? { openUntil: String(state.openUntil) } : {}),
    canAsk: open && followUps.length < limit,
    followUpsLeft: Math.max(0, limit - followUps.length),
    followUpLimit: limit,
  };
}

/**
 * The case's writes. Recording answers and proposed recommendations is a published rule; a
 * recommendation's decision is the reviewer's when the call names one, else the review deadline's.
 * Read from the call's own arguments, because the workflow records the decision step after it.
 */
export function finopsWritesOf(state: AnyState | undefined, tools: Record<string, WriteTool> | undefined): WriteRecord[] {
  const calls: AnyState[] = (state?.toolCalls ?? []).filter((c: AnyState) => c.outcome === "ok" && tools && Object.hasOwn(tools, String(c.ref)));
  const base = writesOf(state, tools);
  return base.map((w, i) => {
    if (w.ref !== "finops-write:set_recommendation_status") return w;
    const args = (calls[i]?.args ?? {}) as AnyState;
    const status = String(args.status ?? "");
    const who = String(args.decided_by ?? "") || state?.reviewer;
    if (status === "approved" || status === "rejected") return { ...w, by: "person", ...(who ? { who } : {}), why: `${status === "approved" ? "Approved" : "Rejected"} by ${who ?? "a reviewer"}.` };
    return { ...w, by: "rule", why: `Nobody decided within ${agentConfig.review.days} days, so the review deadline recorded the recommendations as not reviewed; nothing was approved.` };
  });
}

const COST_PREFIX = "cost-";

/**
 * Start a Cost Sentinel case for a question: cost-<n>, one more than the highest number in use.
 * Two questions asked at once may pick the same number; the second then takes the next.
 */
export async function startCostQuestion(temporal: TemporalSource, question: string, asker?: string): Promise<string> {
  const agent = agentById("finops-cost-sentinel")!;
  const runs = await temporal.listRuns(`WorkflowType = '${agent.caseType}' AND WorkflowId STARTS_WITH '${COST_PREFIX}'`, 1_000);
  let n = Math.max(0, ...runs.map((r) => Number(/^cost-(\d+)$/.exec(r.workflowId)?.[1] ?? 0))) + 1;
  for (let attempt = 0; ; attempt++) {
    const workflowId = `${COST_PREFIX}${n}`;
    try {
      await temporal.start(agent.caseType!, agent.taskQueue!, workflowId, { question, ...(asker ? { asker } : {}) });
      return workflowId;
    } catch (error) {
      if ((error as Error | undefined)?.name !== "WorkflowExecutionAlreadyStartedError" || attempt >= 20) throw error;
      n += 1;
    }
  }
}
