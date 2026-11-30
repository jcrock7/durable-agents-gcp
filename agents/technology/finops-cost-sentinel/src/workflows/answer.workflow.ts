import { ApplicationFailure, condition, proxyActivities, setHandler, workflowInfo } from "@temporalio/workflow";
import { FailureType, MODEL_CALL_OPTIONS, ReviewGate, TOOL_CALL_OPTIONS, failureTypeOf } from "@agents/agent-kit/workflow";
import type { Activities, WasteCandidate } from "../activities.js";
import { agentConfig } from "../agent.config.js";
import { answerCause, days, formatUsd, leadingFinding, policyFilter, reconcile, renderAnswer, resolveScope, scopeKey, typedAmounts, type Breakdown, type Scope } from "../analysis.js";
import { PROMPT_VERSION } from "../prompts/index.js";
import { FollowUpSchema, QuestionInputSchema, type QuestionInput, type WasteCheck } from "../schemas.js";
import { askUpdate, caseStateQuery } from "../signals.js";
import type { Answer, CaseResult, CaseState, CaseStatus, DataFindings, Driver, Evidence, Recommendation, Stage, ToolCallRecord, Usage } from "../types.js";

// Deterministic orchestration only: every model and tool call is an activity.
const { scopeQuestion, investigate, explain } = proxyActivities<Activities>(MODEL_CALL_OPTIONS);
const { measure, breakdown, dataChecks, lookupOwners, wasteScan, recordAnswer, recordRecommendation, setRecommendationStatus, openChangeRequest } = proxyActivities<Activities>(TOOL_CALL_OPTIONS);

export const REVIEW_TIMEOUT = `${agentConfig.review.days} days` as const;
export const FOLLOW_UP_WINDOW = `${agentConfig.followUp.days} days` as const;
const DAY_MS = 24 * 60 * 60 * 1000;

/** A step ended the case: the reason, and the status it ends with. */
class CaseEnd extends Error {
  constructor(readonly status: CaseStatus, readonly why: string) {
    super(why);
  }
}

/**
 * Answer one question about spend, then stay open for follow-ups:
 * scope → measure → data checks → investigate → explain (reconciled) → waste scan → record → (review),
 * then wait up to followUp.days for a follow-up question, which goes round again.
 */
export async function answerCostQuestion(rawInput: QuestionInput): Promise<CaseResult> {
  const parsed = QuestionInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw ApplicationFailure.nonRetryable(`invalid input: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`, "InvalidInput");
  }
  const input = parsed.data;
  const caseId = workflowInfo().workflowId;
  const { limits, analysis } = agentConfig;

  const state: CaseState = {
    question: input.question,
    ...(input.asker ? { asker: input.asker } : {}),
    stage: "scoping",
    reasons: [],
    answers: [],
    evidence: [],
    recommendations: [],
    droppedRecommendations: [],
    followUps: [],
    draftVersion: 0,
    changeRequests: [],
    timeline: [],
    toolCalls: [],
    skillVersions: {},
    usage: [],
    promptVersion: PROMPT_VERSION,
  };
  setHandler(caseStateQuery, () => state);
  const review = new ReviewGate();
  let humanTouches = 0;

  // Follow-up questions, taken only while the case is open for them.
  let accepting = false;
  const pending: Array<{ question: string; asker?: string }> = [];
  setHandler(
    askUpdate,
    (f) => {
      pending.push(f);
      state.followUps.push({ question: f.question, ...(f.asker ? { asker: f.asker } : {}), at: new Date().toISOString() });
      return { accepted: true, seq: state.answers.length + pending.length };
    },
    {
      validator: (f) => {
        if (!accepting) throw new Error("this case is not taking follow-up questions");
        if (state.followUps.length >= limits.followUps) throw new Error(`at most ${limits.followUps} follow-up questions per case`);
        const ok = FollowUpSchema.safeParse(f);
        if (!ok.success) throw new Error(`invalid follow-up: ${ok.error.issues.map((i) => i.message).join("; ")}`);
      },
    },
  );

  function step(name: string, detail = "", s: "done" | "now" | "error" = "done", narration?: string) {
    const last = state.timeline.at(-1);
    if (last?.state === "now") last.state = "done";
    state.timeline.push({ name, at: new Date().toISOString(), detail, state: s, ...(narration?.trim() ? { narration: narration.trim() } : {}) });
  }
  const enter = (stage: Stage) => (state.stage = stage);
  function record(r: { calls?: ToolCallRecord[]; usage?: Usage; skillVersions?: Record<string, string> }) {
    if (r.calls) state.toolCalls.push(...r.calls);
    if (r.usage) state.usage.push(r.usage);
    if (r.skillVersions) Object.assign(state.skillVersions, r.skillVersions);
  }
  const nextRef = () => state.evidence.length + 1;
  const addEvidence = (e: Evidence | Evidence[]) => state.evidence.push(...(Array.isArray(e) ? e : [e]));

  /** One question, start to recorded answer. Throws CaseEnd when the case must stop. Returns waste candidates. */
  async function answerQuestion(question: string, asker: string | undefined, previous?: { question: string; scope: Scope }): Promise<WasteCandidate[]> {
    const seq = state.answers.length + 1;
    const label = seq === 1 ? "" : ` (follow-up ${seq - 1})`;

    // 1. Scope.
    enter("scoping");
    const read = await scopeQuestion({ question, ...(previous ? { previous } : {}) });
    record(read);
    const resolved = resolveScope(read.scope, agentConfig);
    if (!resolved.ok) {
      if (resolved.blocked) throw new CaseEnd("blocked", `the question contains instructions addressed to the agent: ${resolved.blocked}`);
      const why = resolved.declined ?? `the question can't be answered from the billing data: ${resolved.problem}`;
      step(`Declined${label}`, why, "done", `The question was declined: ${why}.`);
      throw new CaseEnd("declined", why);
    }
    const scope = resolved.scope;
    state.scope = scope;
    const period = (p: { start: string; end: string }) => `${p.start} to ${p.end}`;
    step(`Read the question${label}`, `${scope.metric} · ${period(scope.current)}${scope.comparison ? ` against ${period(scope.comparison)}` : ""}${scope.filters.length ? ` · ${scope.filters.map((f) => `${f.dimension}=${f.value}`).join(", ")}` : ""}`, "done", read.scope.narration);

    // 2. Measure: the headline change.
    enter("measuring");
    const measured = await measure({ scope, ref: `E${nextRef()}` });
    record(measured);
    addEvidence(measured.evidence);
    const headline = measured.evidence.breakdown!;
    const flat = scope.comparison !== undefined && Math.abs(headline.totalDeltaCents) < analysis.flatShare * Math.abs(headline.totalComparisonCents);
    step("Measure", scope.comparison ? `${formatUsd(headline.totalCurrentCents)} against ${formatUsd(headline.totalComparisonCents)} (${formatUsd(headline.totalDeltaCents, true)})` : `${formatUsd(headline.totalCurrentCents)} over ${days(scope.current)} days`);

    // 3. Data checks, before any usage story.
    enter("checking_data");
    const checked = await dataChecks({ scope, headlineDeltaCents: headline.totalDeltaCents, nextRef: nextRef() });
    record(checked);
    addEvidence(checked.evidence);
    const findings: DataFindings = checked.findings;
    step(
      "Data checks",
      [
        findings.missing.length ? `missing ${findings.missing.map((m) => `${m.subAccountId} ${m.days.join(", ")}`).join("; ")} (${Math.round(findings.gapShare * 100)}% of the change)` : "export complete",
        findings.nonUsageDeltaCents ? `credits and adjustments ${formatUsd(findings.nonUsageDeltaCents, true)} (${Math.round(findings.nonUsageShare * 100)}%)` : "no credits or adjustments",
      ].join(" · "),
    );

    // 4. Investigate.
    enter("investigating");
    const found = await investigate({ question, scope, evidence: state.evidence, findings, nextRef: nextRef() });
    record(found);
    addEvidence(found.evidence);
    step("Investigate", `${found.evidence.length} tool results · ${found.steps} model steps${found.stoppedAtLimit ? " · stopped at the round limit" : ""}`, "done", found.narration);
    if (found.instructions) throw new CaseEnd("blocked", `billing data contains instructions addressed to the agent: ${found.instructions}`);

    // A breakdown at the question's own scope, for the drivers to come from.
    const atScope = () => state.evidence.filter((e) => e.breakdown && e.breakdown.dimension && scopeKey(e.breakdown.scope) === scopeKey(headline.scope));
    if (!atScope().some((e) => e.breakdown!.dimension === scope.firstDimension)) {
      const b = await breakdown({ scope, dimension: scope.firstDimension, ref: `E${nextRef()}` });
      record(b);
      addEvidence(b.evidence);
    }
    const chargeCategory = atScope().find((e) => e.breakdown!.dimension === "charge_category");
    const billingLeads = leadingFinding(findings, agentConfig) === "billing_artifact";

    // 5–6. Explain, and reconcile the drivers to the headline change (one more try if they don't).
    enter("explaining");
    let feedback: string | undefined;
    let accepted: { explanation: Awaited<ReturnType<typeof explain>>["explanation"]; primary: Evidence; recon: ReturnType<typeof reconcile>; problems: string[] } | undefined;
    for (let attempt = 1; attempt <= limits.explainAttempts; attempt++) {
      const ex = await explain({ question, scope, evidence: state.evidence, findings, notes: found.notes, ...(feedback ? { feedback } : {}) });
      record(ex);
      const explanation = ex.explanation;
      if (explanation.containsInstructions) throw new CaseEnd("blocked", `billing data contains instructions addressed to the agent: ${explanation.instructionsSummary || "unspecified"}`);
      const candidates = atScope();
      const named = candidates.find((e) => e.ref === explanation.primaryRef.replace(/[[\]\s]/g, ""));
      const fallback = (billingLeads ? chargeCategory : undefined) ?? candidates.find((e) => e.breakdown!.dimension === scope.firstDimension) ?? candidates[0]!;
      const primary = named ?? fallback;
      const recon = reconcile(headline, primary.breakdown as Breakdown, explanation.drivers.map((d) => d.key));
      const problems = [...recon.problems];
      if (explanation.primaryRef && !named) problems.push(`${explanation.primaryRef} is not a compare_periods breakdown at the question's scope`);
      if (billingLeads && primary.breakdown!.dimension !== "charge_category" && chargeCategory) {
        problems.push(`credits or adjustments are ${Math.round(findings.nonUsageShare * 100)}% of the change: take the charge_category breakdown (${chargeCategory.ref}) as primaryRef and name them first`);
      }
      const typed = typedAmounts([explanation.answer, ...explanation.drivers.map((d) => d.note)].join("\n"));
      if (typed.length) problems.push(`the answer types amounts itself (${typed.join(", ")}); write [CHANGE] and [D1]… instead`);
      accepted = { explanation, primary, recon, problems };
      if (problems.length === 0) break;
      feedback = problems.join("; ");
      if (attempt < limits.explainAttempts) step("Answer refused", feedback, "done", `The draft answer was sent back: ${feedback}.`);
    }
    const { explanation, primary, recon, problems } = accepted!;
    const reconciled = problems.length === 0;

    // Owners from the owners table, for application drivers.
    const appKeys = primary.breakdown!.dimension === "application" ? recon.drivers.map((d) => d.key).filter((k) => !k.startsWith("(")) : [];
    let owners: Record<string, { team: string; contact: string }> = {};
    if (appKeys.length) {
      const looked = await lookupOwners({ applications: appKeys });
      record(looked);
      owners = looked.owners;
    }
    const knownRefs = new Set(state.evidence.map((e) => e.ref));
    const drivers: Driver[] = recon.drivers.map((row, i) => {
      const d = explanation.drivers.find((x) => x.key === row.key)!;
      return {
        rank: i + 1,
        key: row.key,
        dimension: primary.breakdown!.dimension,
        currentCents: row.currentCents,
        comparisonCents: row.comparisonCents,
        deltaCents: row.deltaCents,
        cause: d.cause,
        evidenceRefs: [primary.ref, ...d.evidenceRefs.map((r) => r.replace(/[[\]\s]/g, "")).filter((r) => knownRefs.has(r) && r !== primary.ref)],
        note: d.note.replace(/[$€£]\s?\d[\d,]*(?:\.\d+)?/g, "[amount removed]"),
        ...(owners[row.key] ? { owner: owners[row.key] } : {}),
      };
    });
    const rawText = typedAmounts(explanation.answer).length && !reconciled ? explanation.answer.replace(/[$€£]\s?\d[\d,]*(?:\.\d+)?|\b\d[\d,]*(?:\.\d+)?\s?(?:USD|dollars)\b/gi, "[amount removed]") : explanation.answer;
    const fallbackText = scope.comparison
      ? flat
        ? `Spend was flat: [CHANGE] (${formatUsd(headline.totalCurrentCents)} against ${formatUsd(headline.totalComparisonCents)}) [${measured.evidence.ref}].`
        : `Spend changed by [CHANGE]: ${formatUsd(headline.totalCurrentCents)} against ${formatUsd(headline.totalComparisonCents)} [${measured.evidence.ref}].`
      : `Spend was ${formatUsd(headline.totalCurrentCents)} over ${days(scope.current)} days [${measured.evidence.ref}].`;
    const text = renderAnswer(rawText.trim() || fallbackText, drivers, headline.totalDeltaCents);
    const caveats = [
      ...resolved.notes,
      ...findings.missing.map((m) => `The billing export is missing ${m.subAccountId} for ${m.days.join(" and ")} (the ${m.period} period); about ${formatUsd(findings.gapCents)} of spend is not in the data, so part of the change is missing data, not spend.`),
      ...explanation.caveats.map((c) => c.replace(/[$€£]\s?\d[\d,]*(?:\.\d+)?/g, "[amount removed]")),
      ...(reconciled ? [] : [`Not reconciled: ${problems.join("; ")}.`]),
    ];
    const cited = [...new Set([...(text.match(/\[E\d+\]/g) ?? []).map((r) => r.slice(1, -1)), ...drivers.flatMap((d) => d.evidenceRefs)])].filter((r) => knownRefs.has(r));
    const answer: Answer = {
      seq,
      question,
      ...(asker ? { asker } : {}),
      scope,
      scopeNotes: resolved.notes,
      headline: { currentCents: headline.totalCurrentCents, comparisonCents: headline.totalComparisonCents, deltaCents: headline.totalDeltaCents, flat },
      text,
      cause: answerCause({ gapShare: findings.gapShare, nonUsageShare: findings.nonUsageShare, flat, topCause: drivers[0]?.cause }, agentConfig),
      primaryRef: primary.ref,
      dimension: primary.breakdown!.dimension,
      drivers,
      otherCents: recon.otherCents,
      reconciled,
      reconcileProblems: problems,
      caveats,
      dataFindings: findings,
      citedEvidence: cited,
    };
    step(`Answer${label}`, `${drivers.length} drivers · ${reconciled ? "reconciled" : "not reconciled"} · cause ${answer.cause}`, "done", explanation.narration);

    // 7. Waste scan, when the question or a driver concerns idle or oversized machines.
    const checks = new Set<WasteCheck>(scope.wasteChecks);
    if (drivers.some((d) => d.cause === "idle")) checks.add("idle");
    if (drivers.some((d) => d.cause === "overprovisioned")) checks.add("rightsize");
    if (scope.kind === "waste" && checks.size === 0) for (const c of ["idle", "weekend", "rightsize"] as const) checks.add(c);
    let kept: WasteCandidate[] = [];
    if (checks.size) {
      enter("scanning_waste");
      const scan = await wasteScan({ scope, checks: [...checks], nextRef: nextRef() });
      record(scan);
      addEvidence(scan.evidence);
      const already = new Set(state.recommendations.map((r) => `${r.type}|${r.resourceId}`));
      const policy = policyFilter(scan.candidates, agentConfig.waste.productionProjects);
      state.droppedRecommendations.push(...policy.dropped);
      kept = policy.kept.filter((c) => !already.has(`${c.type}|${c.resourceId}`));
      // A waste question's cause is what the scan found, or nothing.
      if (scope.kind === "waste") answer.cause = kept.some((c) => c.type !== "rightsize") ? "idle" : kept.length ? "overprovisioned" : "none";
      const saving = kept.reduce((s, c) => s + c.monthlySavingCents, 0);
      step("Waste scan", `${[...checks].join(", ")} over ${scan.window.start} to ${scan.window.end}: ${kept.length} candidates, ${formatUsd(saving)} a month${policy.dropped.length ? ` · ${policy.dropped.length} left out by policy` : ""}`, "done", kept.length ? `Found ${kept.length} ${kept.length === 1 ? "thing" : "things"} worth changing, saving about ${formatUsd(saving)} a month.` : "Found nothing worth changing.");
    }

    // 8. Record the answer now: reviewing recommendations never holds the explanation back.
    state.answer = answer;
    state.answers.push(answer);
    enter("recording");
    record(await recordAnswer({ caseId, seq, question, status: reconciled ? "answered" : "unreconciled", answer, runId: caseId }));
    return kept;
  }

  /** Record recommendations, then wait for a person to approve or reject the set. */
  async function reviewRecommendations(candidates: WasteCandidate[]) {
    const set: Recommendation[] = [];
    for (const c of candidates) {
      const recorded = await recordRecommendation({ caseId, candidate: c, runId: caseId });
      record(recorded);
      const rec: Recommendation = { id: recorded.recommendationId, ...c, status: "proposed" };
      set.push(rec);
      state.recommendations.push(rec);
    }
    enter("awaiting_review");
    state.draftVersion += 1;
    step("Waiting for a decision", `${set.length} recommendations, ${formatUsd(set.reduce((s, r) => s + r.monthlySavingCents, 0))} a month`, "now", "Waiting for a person to approve or reject the recommendations. Nothing changes until then, and the agent changes nothing itself.");
    const verdict = await review.wait(state.draftVersion, REVIEW_TIMEOUT);
    const status = !verdict ? "expired" : verdict.approved ? "approved" : "rejected";
    if (verdict) {
      humanTouches += 1;
      if (verdict.reviewer) state.reviewer = verdict.reviewer;
      if (verdict.feedback?.trim()) state.reviewNote = verdict.feedback.trim();
    }
    for (const r of set) {
      record(await setRecommendationStatus({ recommendationId: r.id ?? 0, status, decidedBy: verdict?.reviewer ?? "" }));
      r.status = status;
      if (verdict?.reviewer) r.decidedBy = verdict.reviewer;
    }
    step(
      status === "approved" ? "Approved" : status === "rejected" ? "Rejected" : "No decision",
      verdict ? [verdict.reviewer, verdict.feedback?.trim()].filter(Boolean).join(" · ") : `no decision within ${REVIEW_TIMEOUT}`,
      "done",
      status === "expired" ? `Nobody decided within ${REVIEW_TIMEOUT}; the recommendations are recorded as not reviewed.` : `${verdict?.reviewer ?? "A reviewer"} ${status} the recommendations${verdict?.feedback?.trim() ? `: ${verdict.feedback.trim()}` : ""}.`,
    );

    // M6: approved changes leave as one pull request for the owning teams to merge. A failure to
    // open it (no github server deployed, GitHub down after retries) is recorded, never fatal: the
    // decision itself is already recorded.
    if (status === "approved" && agentConfig.changeRequests.enabled) {
      enter("opening_change_request");
      const branch = `finops/${caseId}`;
      const path = `finops/changes/${caseId}.yaml`;
      try {
        const pr = await openChangeRequest({ caseId, question: state.answer?.question ?? input.question, approver: verdict?.reviewer ?? "a reviewer", approvedOn: new Date().toISOString().slice(0, 10), recommendations: set });
        record(pr);
        state.changeRequests.push({ opened: true, number: pr.number, url: pr.url, branch: pr.branch, path: pr.path, recommendationIds: pr.recommendationIds });
        step("Change request opened", `pull request #${pr.number}: ${pr.path}`, "done", `Opened pull request #${pr.number} with the approved changes for the owning teams to merge; the agent changes nothing itself.`);
      } catch (error) {
        const reason = (error as Error & { cause?: Error }).cause?.message ?? (error as Error).message;
        state.changeRequests.push({ opened: false, branch, path, recommendationIds: set.map((r) => r.id ?? 0), reason });
        step("No change request", reason, "done", `The approval is recorded, but no pull request was opened: ${reason}.`);
      }
    }
  }

  function finalStatus(): CaseStatus {
    if (state.answers.some((a) => !a.reconciled)) return "unreconciled";
    const recs = state.recommendations;
    if (recs.some((r) => r.status === "approved")) return "answered_with_recommendations";
    if (recs.length && recs.every((r) => r.status === "rejected")) return "recommendations_rejected";
    if (recs.some((r) => r.status === "expired")) return "recommendations_expired";
    return "answered";
  }

  function finish(status: CaseStatus, reasons: string[] = []): CaseResult {
    state.status = status;
    state.reasons.push(...reasons);
    accepting = false;
    enter("done");
    step(`Finished: ${status.replace(/_/g, " ")}`, reasons.join("; "), "done", `Case finished as ${status.replace(/_/g, " ")}${reasons.length ? `: ${reasons.join("; ")}` : ""}.`);
    const last = state.answer;
    const top = last?.drivers[0];
    return {
      question: input.question,
      status,
      reasons: state.reasons,
      ...(last ? { cause: last.cause, deltaCents: last.headline.deltaCents, reconciled: last.reconciled } : {}),
      ...(top ? { topDriver: { dimension: top.dimension, key: top.key, deltaCents: top.deltaCents } } : {}),
      recommendations: state.recommendations.map((r) => ({ type: r.type, resourceId: r.resourceId, monthlySavingCents: r.monthlySavingCents, status: r.status })),
      answers: state.answers.length,
      humanTouches,
      citedEvidence: last?.citedEvidence ?? [],
      toolCalls: state.toolCalls.length,
      usage: state.usage,
      skillVersions: state.skillVersions,
      promptVersion: PROMPT_VERSION,
    };
  }

  try {
    const first = await answerQuestion(input.question, input.asker);
    if (first.length) await reviewRecommendations(first);

    // Open for follow-ups until a quiet followUp.days.
    for (;;) {
      accepting = state.followUps.length < limits.followUps;
      if (!accepting) break;
      enter("open_for_follow_up");
      state.openUntil = new Date(Date.now() + agentConfig.followUp.days * DAY_MS).toISOString();
      step("Open for follow-up questions", `until ${state.openUntil.slice(0, 10)}`, "now", "The answer is ready. The case takes follow-up questions for the next few days.");
      const asked = await condition(() => pending.length > 0, FOLLOW_UP_WINDOW);
      accepting = false;
      if (!asked) break;
      while (pending.length) {
        const f = pending.shift()!;
        const previous = state.answer ? { question: state.answer.question, scope: state.answer.scope } : undefined;
        try {
          const more = await answerQuestion(f.question, f.asker, previous);
          if (more.length) await reviewRecommendations(more);
        } catch (error) {
          // A declined follow-up is an answer, not the end of the case.
          if (error instanceof CaseEnd && error.status === "declined") {
            state.reasons.push(`follow-up declined: ${error.why}`);
            continue;
          }
          throw error;
        }
      }
    }
    state.openUntil = undefined;
    return finish(finalStatus());
  } catch (error) {
    if (error instanceof CaseEnd) return finish(error.status, [error.why]);
    // A guardrail block is an answer, not a crash.
    if (failureTypeOf(error) === FailureType.GuardrailBlocked) {
      return finish("blocked", [(error as Error & { cause?: Error }).cause?.message ?? "blocked by the guardrail"]);
    }
    throw error;
  }
}
