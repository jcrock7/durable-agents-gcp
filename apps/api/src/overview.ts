// Per-agent figures for the Overview: how each loaded case ended, by day, and the agent's headline rates.
// Every figure is a count, a sum or a median of the cases the overview loaded; nothing is estimated.
import type { AgentEntry } from "./registry.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyState = Record<string, any>;

/** How a case stands, in the Overview's five plain outcomes. */
export type Outcome = "auto" | "decided" | "waiting" | "stopped" | "open";

export interface CaseLike {
  summary: { workflowId: string; startedAt: string; temporalStatus: string; status: string | null; needsPerson: boolean; costUsd: number; costRecorded?: boolean; amountCents?: number };
  state?: AnyState;
}

export interface AgentDay {
  /** UTC date, YYYY-MM-DD. */
  day: string;
  auto: number;
  decided: number;
  waiting: number;
  stopped: number;
  open: number;
}

export interface AgentOverview {
  agentId: string;
  /** Cases loaded for this agent; `capped` when the load limit cut off older cases inside the 7 days. */
  cases: number;
  capped: boolean;
  days: AgentDay[];
  closed: number;
  closedWithoutPerson: number;
  /** Null below the rate floor, or for an agent whose every case is reviewed by design. */
  closedWithoutPersonPct: number | null;
  alwaysReviewed: boolean;
  waiting: number;
  waitingAmountCents: number;
  oldestWaitingSince: string | null;
  medianSecondsToProposal: number | null;
  costPerCaseUsd: number | null;
}

const STOPPED = new Set(["blocked", "escalated", "expired"]);
const ENDED = new Set(["TERMINATED", "CANCELED", "FAILED", "TIMED_OUT"]);
/** A step that hands work to a person: a proposal, a draft or a pull request. */
const PROPOSAL = /^(propose|draft|write brief|open pull request|open pr)/i;

/** Did a person decide this case? A reviewer on the state, or an approval in the timeline. */
function decidedByPerson(state: AnyState | undefined): boolean {
  if (!state) return false;
  if (state.reviewer) return true;
  const timeline: AnyState[] = Array.isArray(state.timeline) ? state.timeline : [];
  return timeline.some((e) => /^(approved|rejected|escalated by reviewer)/i.test(String(e.name ?? "")));
}

export function outcomeOf(c: CaseLike): Outcome {
  const { summary, state } = c;
  if (summary.needsPerson) return "waiting";
  const status = String(summary.status ?? state?.status ?? "");
  if (STOPPED.has(status)) return "stopped";
  if (summary.temporalStatus !== "COMPLETED" || ENDED.has(summary.temporalStatus)) return "open";
  if (status === "rejected_by_reviewer" || decidedByPerson(state) || state?.route?.needsPerson) return "decided";
  return "auto";
}

const utcDay = (t: number) => new Date(t).toISOString().slice(0, 10);

export function agentOverview(agent: AgentEntry, cases: CaseLike[], opts: { now?: number; limit: number; rateFloor: number }): AgentOverview {
  const now = opts.now ?? Date.now();
  const days: AgentDay[] = Array.from({ length: 7 }, (_, i) => ({ day: utcDay(now - (6 - i) * 86_400_000), auto: 0, decided: 0, waiting: 0, stopped: 0, open: 0 }));
  const byDay = new Map(days.map((d) => [d.day, d]));
  for (const c of cases) {
    const d = byDay.get(c.summary.startedAt.slice(0, 10));
    if (d) d[outcomeOf(c)]++;
  }
  const weekStart = Date.parse(`${days[0]!.day}T00:00:00.000Z`);
  const oldestLoaded = cases.reduce((m, c) => Math.min(m, Date.parse(c.summary.startedAt)), Infinity);

  const closed = cases.filter((c) => c.summary.temporalStatus === "COMPLETED" && !c.summary.needsPerson);
  const closedWithoutPerson = closed.filter((c) => outcomeOf(c) === "auto").length;
  const alwaysReviewed = agent.alwaysReviewed === true;
  const waiting = cases.filter((c) => c.summary.needsPerson);
  const toProposal = cases
    .map((c) => {
      const t: AnyState[] = Array.isArray(c.state?.timeline) ? c.state!.timeline : [];
      const at = t.find((e) => PROPOSAL.test(String(e.name ?? "")))?.at;
      return at && t[0] ? (Date.parse(at) - Date.parse(t[0].at)) / 1000 : NaN;
    })
    .filter((n) => Number.isFinite(n) && n >= 0)
    .sort((x, y) => x - y);
  const costed = cases.filter((c) => c.summary.costRecorded !== false && c.summary.costUsd > 0);

  return {
    agentId: agent.id,
    cases: cases.length,
    capped: cases.length >= opts.limit && oldestLoaded > weekStart,
    days,
    closed: closed.length,
    closedWithoutPerson,
    closedWithoutPersonPct: !alwaysReviewed && closed.length >= opts.rateFloor ? Math.round((100 * closedWithoutPerson) / closed.length) : null,
    alwaysReviewed,
    waiting: waiting.length,
    waitingAmountCents: waiting.reduce((s, c) => s + Math.abs(c.summary.amountCents ?? 0), 0),
    oldestWaitingSince: waiting.map((c) => c.summary.startedAt).sort()[0] ?? null,
    medianSecondsToProposal: toProposal.length ? toProposal[Math.floor((toProposal.length - 1) / 2)]! : null,
    costPerCaseUsd: costed.length ? costed.reduce((s, c) => s + c.summary.costUsd, 0) / costed.length : null,
  };
}
