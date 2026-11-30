import { useState, type ReactNode } from "react";
import { caseHash } from "../routes.js";
import { ago, caseTag, cents, costText, dateTime, plain, postJson, sourceLabel, titleCase, type AnyState, type CaseDetail } from "../api.js";
import { Term } from "../Glossary.js";
import { clock, StepStrip, stepTime, type Chapter, type Step } from "../StepStrip.js";
import { AuditTrail, callsBetween, cited, Fact, KvRow, OutcomeBand, preparedLine, ReviewBar, RuleLine, SkillsUsed, StepCalls, WriteLine, type ActionProps, type CaseProps } from "../CaseParts.js";
import { Mark, MarkLegend, SheetColumns, SheetHead } from "../sheet.js";
import { vocab } from "../vocab.js";

// The Cost Sentinel's case sheet: its domain layer (cloud-cost words and layout), built from shared parts. Every
// figure comes from the case state (agents/technology/finops-cost-sentinel/src/types.ts), where it was copied from
// a governed query's result, or from the API (detail.finops: answers, recommendations, evidence in plain words).

type Finops = NonNullable<CaseDetail["finops"]>;

/** "+$4,935.84", "−$1,320.00", "$0.00": a change, signed, from integer cents. */
export const change = (c: number | null | undefined) => (c == null ? "–" : c === 0 ? cents(0) : `${c > 0 ? "+" : "−"}${cents(Math.abs(c))}`);
const span = (p?: { start: string; end: string }) => (p ? `${p.start} to ${p.end}` : "");
/** A breakdown dimension in words: "sub_account" → "project", "sku" → "SKU". */
const dim = (d: string) => (d === "sku" ? "SKU" : d === "sub_account" ? "project" : d.replace(/_/g, " "));
/** A recorded step name in title case, keeping "follow-up" one word. */
const stepTitle = (name: string) => titleCase(name).replace(/\bfollow up\b/gi, "Follow-Up");

const CAUSE: Record<string, string> = {
  usage: "Usage",
  idle: "Idle",
  overprovisioned: "Oversized",
  pricing: "Pricing",
  billing_artifact: "Credit or Adjustment",
  data_gap: "Missing Data",
  unattributed: "Unattributed",
  none: "No Material Change",
};
const REC_TYPE: Record<string, string> = { stop_idle: "Stop Idle Machine", rightsize: "Rightsize", schedule_hours: "Schedule Working Hours" };
const REC_STATUS: Record<string, [string, string]> = { proposed: ["warn", "Proposed"], approved: ["ok", "Approved"], rejected: ["idle", "Rejected"], expired: ["idle", "Not Reviewed"] };
/** What approving one recommendation asks its owners to do. The agent itself changes nothing. */
const DOES: Record<string, string> = { stop_idle: "stop", rightsize: "move to the next machine size down", schedule_hours: "run only in working hours" };

/** What approving does, in one sentence a reviewer can rely on. */
export function approveEffect(recs: AnyState[], savingCents: number): string {
  const owners = [...new Set(recs.map((r) => r.team).filter(Boolean))];
  const names = recs.map((r) => r.resourceName).join(" and ");
  const what = [...new Set(recs.map((r) => DOES[r.type] ?? "change"))].join(" or ");
  return `all ${recs.length} ${recs.length === 1 ? "recommendation is" : "recommendations are"} recorded as approved, with you as the approver: ${owners.length ? owners.join(", ") : "the owners"} ${owners.length === 1 ? "is" : "are"} asked to ${what} ${names}, saving about ${cents(savingCents)} a month by the query's estimate. The agent opens one pull request with the approved changes for the owners to merge; it changes no infrastructure itself.`;
}

export const REJECT_EFFECT = "all the recommendations are recorded as rejected, with your reason. Nothing changes, the answer stays as it is, and the agent does not propose them again on this case.";

/** What the case ended as, or where it stands once nobody needs to decide. */
function outcomeOf(s: AnyState, f: Finops | undefined): { tone: "ok" | "warn" | "idle" | "crit"; title: string; body: ReactNode } | undefined {
  const why = (s.reasons ?? []).map((r: string) => plain(r)).join("; ");
  const recs = f?.recommendations ?? [];
  const saving = cents(f?.totalSavingCents ?? 0);
  const who = s.reviewer ? ` by ${s.reviewer}` : "";
  const ask = f?.canAsk && f.openUntil ? ` The case takes follow-up questions until ${dateTime(f.openUntil)}.` : "";
  switch (s.status) {
    case "answered":
      return { tone: "ok", title: "Answered", body: `The question was answered${recs.length ? "" : " and nothing was found worth changing"}.` };
    case "answered_with_recommendations":
      return { tone: "ok", title: "Answered · Recommendations Approved", body: `The question was answered and ${recs.filter((r) => r.status === "approved").length} recommendations, about ${saving} a month, were approved${who}. The agent changed nothing itself.` };
    case "recommendations_rejected":
      return { tone: "idle", title: "Recommendations Rejected", body: `The question was answered; the recommendations were rejected${who}${s.reviewNote ? `: ${s.reviewNote}` : ""}. Nothing changed.` };
    case "recommendations_expired":
      return { tone: "idle", title: "Recommendations Not Reviewed", body: "The question was answered; nobody decided on the recommendations in time, so they are recorded as not reviewed. Nothing changed." };
    case "unreconciled":
      return { tone: "warn", title: "Not Reconciled", body: "The question was answered, but the drivers did not add up to the total change. Read the figures with care." };
    case "declined":
      return { tone: "idle", title: "Declined", body: `${why || "The billing data cannot answer this question"}.` };
    case "blocked":
      return { tone: "crit", title: "Blocked", body: `${why || "A guardrail stopped the run"}. No answer was given.` };
  }
  if (s.stage === "open_for_follow_up") {
    const decided = recs.length && recs.every((r) => r.status !== "proposed") ? ` The recommendations were ${recs[0]!.status === "expired" ? "not reviewed" : recs[0]!.status}${who}.` : "";
    return { tone: "idle", title: "Answered · Open for Follow-Ups", body: `The answer is ready.${decided}${ask}` };
  }
  return undefined;
}

const CHAPTER: Array<[string, RegExp]> = [
  ["Measured", /^(read the question|measure|data checks)/i],
  ["Investigated", /^(investigate|answer refused)/i],
  ["Answered", /^(answer|waste scan|declined)/i],
];

/** One answer's text and its scope, for the main answer and each earlier one. */
function AnswerText({ a, prefix }: { a: AnyState; prefix: string }) {
  return (
    <>
      <p className="rec">{cited(String(a.text ?? ""), prefix)}</p>
      {a.headline?.flat && <p className="muted">No material change: under the flat-spend threshold of the comparison period's total.</p>}
      {a.reconciled === false && (
        <p className="gap crit">
          <b>Not reconciled.</b> {(a.reconcileProblems ?? []).map((x: string) => plain(x)).join("; ") || "The drivers do not add up to the total change."}
        </p>
      )}
    </>
  );
}

export function FinopsCase({ detail, agent, me, onChanged }: CaseProps) {
  const { summary } = detail;
  const s = detail.state!;
  const v = vocab(agent);
  const f = detail.finops ?? undefined;
  const [tagClass, tagText] = caseTag(summary);

  const a: AnyState | undefined = f?.answer ?? s.answer;
  const recs: AnyState[] = f?.recommendations ?? s.recommendations ?? [];
  const proposed = recs.filter((r) => r.status === "proposed");
  const timeline: AnyState[] = s.timeline ?? [];
  const calls: AnyState[] = s.toolCalls ?? [];
  const writes = detail.writes ?? [];
  const evidence = f?.evidence ?? [];
  const raw = new Map<string, AnyState>((s.evidence ?? []).map((e: AnyState) => [String(e.ref), e]));
  const deadline = summary.needsPerson ? detail.deadline : undefined;
  const outcome = summary.needsPerson ? undefined : outcomeOf(s, f);
  const scope: AnyState | undefined = a?.scope ?? s.scope;
  const findings: AnyState | undefined = a?.dataFindings;
  const drivers: AnyState[] = a?.drivers ?? [];
  const primary = a?.primaryRef ? raw.get(String(a.primaryRef))?.breakdown : undefined;
  const filters = (scope?.filters ?? []).map((x: AnyState) => `${dim(String(x.dimension))} ${x.value}`).join(", ");
  const savingWaiting = proposed.reduce((t, r) => t + (Number(r.monthlySavingCents) || 0), 0);

  const steps: Step[] = timeline.map((t, i) => {
    const now = t.state === "now";
    const mine = now && summary.needsPerson;
    const stepCalls = callsBetween(timeline, calls, i);
    return {
      title: mine ? "Your Decision" : stepTitle(String(t.name)),
      result: mine ? "Nothing changes until you decide" : plain(String(t.detail ?? "")),
      time: stepTime(timeline as Array<{ at: string; state?: string }>, i),
      now,
      detail: [
        ...(stepCalls.length ? [{ label: "What Ran", body: <StepCalls calls={stepCalls} writes={writes} /> }] : []),
        { label: "Recorded", body: <span>{clock(t.at)}</span> },
        { label: "Result", body: <span>{mine ? "The recommendations wait for your decision; the answer is already out." : String(t.narration ?? "") || plain(String(t.detail ?? "")) || "Done."}</span> },
      ],
    };
  });
  const chapters: Chapter[] | undefined =
    steps.length > 4
      ? (() => {
          const out: Chapter[] = [...CHAPTER.map(([title]) => ({ title, steps: [] as number[] })), { title: summary.needsPerson ? "Your Decision" : "Decided", steps: [] }, { title: "Follow-Ups", steps: [] }];
          let at = 0;
          timeline.forEach((t, i) => {
            const name = String(t.name);
            if (/\(follow-up \d+\)$/i.test(name) || at === CHAPTER.length + 1) at = CHAPTER.length + 1;
            else if (/^(waiting for a decision|approved|rejected|no decision|open for follow-up|finished)/i.test(name)) at = CHAPTER.length;
            else {
              const k = CHAPTER.findIndex(([, re]) => re.test(name));
              if (k >= 0) at = Math.max(at, k);
            }
            out[at]!.steps.push(i);
          });
          return out;
        })()
      : undefined;

  const layout = agent.layout?.case ?? { main: ["answer", "drivers", "data", "caveats", "proposal", "earlier", "sources", "followup"], margin: ["legend", "stops", "run"] };
  const blocks: Record<string, ReactNode> = {
    answer: (
      <section className="sec" aria-labelledby="ans-h">
        <h2 id="ans-h">
          Answer
          {f && f.earlier.length > 0 && <span className="sec-sub">to follow-up {f.earlier.length}: “{a?.question}”</span>}
        </h2>
        {a ? <AnswerText a={a} prefix={v.citePrefix} /> : <p className="rec">{s.status ? "No answer was given." : "No answer yet. The agent is working on the question."}</p>}
      </section>
    ),
    drivers: a && (
      <section className="sec" aria-labelledby="drv-h">
        <h2 id="drv-h">
          <Term term="Driver">Drivers</Term>
          <span className="sec-sub">
            by {dim(String(a.dimension ?? primary?.dimension ?? "breakdown"))}
            {a.primaryRef ? ` · from ${a.primaryRef}` : ""} · <Term term="Reconciled">{a.reconciled ? "reconciled to the change" : "not reconciled"}</Term>
          </span>
        </h2>
        {drivers.length === 0 ? (
          <p className="muted">No driver explains the change; it was spread across everything.</p>
        ) : (
          <div className="table-wrap">
            <table className="ledger">
              <thead>
                <tr>
                  <th>Driver</th>
                  <th className="num">Change (compare_periods)</th>
                  <th>Cause</th>
                  <th>{v.counterparty}</th>
                  <th>{v.sources}</th>
                </tr>
              </thead>
              <tbody>
                {drivers.map((d) => (
                  <tr key={d.key}>
                    <td>
                      <b>{d.key}</b>
                      {d.note && <span className="sub">{d.note}</span>}
                    </td>
                    <td className="num">
                      {change(d.deltaCents)}
                      <Mark k="recorded" />
                      <span className="sub">
                        {cents(d.comparisonCents)} → {cents(d.currentCents)}
                      </span>
                    </td>
                    <td>{CAUSE[d.cause] ?? titleCase(d.cause)}</td>
                    <td>
                      {d.owner ? (
                        <>
                          {d.owner.team}
                          <span className="sub">{d.owner.contact}</span>
                        </>
                      ) : (
                        <>
                          Not recorded
                          <Mark k="absent" />
                        </>
                      )}
                    </td>
                    <td>
                      {(d.evidenceRefs ?? []).map((r: string, j: number) => (
                        <span key={r}>
                          {j > 0 && " "}
                          <span className="cite">{r}</span>
                        </span>
                      ))}
                    </td>
                  </tr>
                ))}
                <tr>
                  <td>Everything else</td>
                  <td className="num">
                    {change(a.otherCents)}
                    <Mark k="totalled" />
                  </td>
                  <td />
                  <td />
                  <td />
                </tr>
                <tr className="sum">
                  <td>
                    Total change <span className="sub">{span(scope?.current)}{scope?.comparison ? ` against ${span(scope.comparison)}` : ""}</span>
                  </td>
                  <td className="num">
                    {change(a.headline?.deltaCents)}
                    <Mark k={a.reconciled ? "rule" : "recorded"} />
                  </td>
                  <td />
                  <td />
                  <td />
                </tr>
              </tbody>
            </table>
          </div>
        )}
      </section>
    ),
    data: findings && (findings.missing?.length > 0 || findings.nonUsageDeltaCents) ? (
      <section className="sec" aria-labelledby="data-h">
        <h2 id="data-h">Data and Billing Checks</h2>
        {(findings.missing ?? []).map((m: AnyState) => (
          <p key={`${m.subAccountId}-${m.period}`} className="gap">
            <b>Missing export days.</b> The billing export has no rows for {m.subAccountId} on {(m.days ?? []).join(" and ")} (the {m.period} period). About {cents(findings.gapCents)}
            <Mark k="recorded" /> of spend is not in the data, {Math.round(Number(findings.gapShare ?? 0) * 100)}% of the change.
          </p>
        ))}
        {findings.nonUsageDeltaCents ? (
          <ul className="rules">
            <RuleLine tone="note" label="Note:">
              Credits, adjustments and tax moved by {change(findings.nonUsageDeltaCents)}
              <Mark k="recorded" />, {Math.round(Number(findings.nonUsageShare ?? 0) * 100)}% of the change: billing, not usage.
            </RuleLine>
          </ul>
        ) : null}
      </section>
    ) : null,
    caveats: a && (a.caveats ?? []).length > 0 && (
      <section className="sec" aria-labelledby="cav-h">
        <h2 id="cav-h">What the Answer Cannot Tell</h2>
        <ul className="rules">
          {(a.caveats as string[]).map((c) => (
            <RuleLine key={c} tone="note" label="Caveat:">
              {c}
            </RuleLine>
          ))}
        </ul>
      </section>
    ),
    proposal: (recs.length > 0 || (f?.droppedRecommendations ?? []).length > 0) && (
      <section className="sec" aria-labelledby="recs-h">
        <h2 id="recs-h">
          <Term term="Recommendation">{v.proposal}</Term>
          <span className="sec-sub">
            {recs.length} · about {cents(f?.totalSavingCents ?? 0)} a month · the agent changes nothing itself
          </span>
        </h2>
        {recs.length > 0 && (
          <div className="table-wrap">
            <table className="ledger">
              <thead>
                <tr>
                  <th>Resource</th>
                  <th>Recommendation</th>
                  <th className="num">Monthly Saving (estimate_savings)</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {recs.map((r) => {
                  const [cls, label] = REC_STATUS[r.status] ?? ["idle", titleCase(r.status)];
                  return (
                    <tr key={`${r.type}|${r.resourceId}`}>
                      <td>
                        <b>{r.resourceName}</b>
                        <span className="sub">
                          {r.subAccountId}
                          {r.team ? ` · ${r.team}` : ""}
                        </span>
                        <span className="sub mono">{r.resourceId}</span>
                      </td>
                      <td>
                        {REC_TYPE[r.type] ?? titleCase(r.type)}
                        <span className="sub">{cited(String(r.rationale ?? ""), v.citePrefix)}</span>
                        <span className="sub">Basis: {r.basis}</span>
                      </td>
                      <td className="num">
                        {cents(r.monthlySavingCents)}
                        <Mark k="recorded" />
                      </td>
                      <td>
                        <span className={`tag ${cls}`}>{label}</span>
                        {r.decidedBy && <span className="sub">{r.decidedBy}</span>}
                      </td>
                    </tr>
                  );
                })}
                {recs.length > 1 && (
                  <tr className="sum">
                    <td>Total</td>
                    <td />
                    <td className="num">
                      {cents(f?.totalSavingCents ?? 0)}
                      <Mark k="totalled" />
                    </td>
                    <td />
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        )}
        {(f?.changeRequests ?? []).length > 0 && (
          <>
            <h3>Change Request</h3>
            <ul className="rules">
              {f!.changeRequests.map((c) => (
                <RuleLine key={c.path} tone={c.opened ? "ok" : "note"} label={c.opened ? "Opened:" : "Not opened:"}>
                  {c.opened ? (
                    <>
                      {c.url ? <a href={c.url}>pull request #{c.number}</a> : <>pull request #{c.number}</>} adds <span className="mono">{c.path}</span>; the owning teams merge it, or close it to decline.
                    </>
                  ) : (
                    <>the approval is recorded, but no pull request was opened: {plain(c.reason ?? "unknown reason")}.</>
                  )}
                </RuleLine>
              ))}
            </ul>
          </>
        )}
        {(f?.droppedRecommendations ?? []).length > 0 && (
          <>
            <h3>Left Out by Policy</h3>
            <ul className="rules">
              {f!.droppedRecommendations.map((d) => (
                <RuleLine key={d.resourceId} tone="note" label="Left out:">
                  <span className="mono">{d.resourceId}</span>: {plain(d.reason)}.
                </RuleLine>
              ))}
            </ul>
          </>
        )}
      </section>
    ),
    earlier: f && f.earlier.length > 0 && (
      <section className="sec" aria-labelledby="earlier-h">
        <h2 id="earlier-h">
          Earlier Answers <span className="sec-sub">{f.earlier.length} before the latest follow-up</span>
        </h2>
        {f.earlier.map((e) => (
          <div key={e.seq}>
            <h3>
              {e.seq === 1 ? "The question" : `Follow-up ${e.seq - 1}`}: “{e.question}”
            </h3>
            <dl className="kv">
              <KvRow k="Change (compare_periods)" v={change(e.headline?.deltaCents)} mark="recorded" />
              <KvRow k="Top driver" v={e.drivers?.[0] ? `${e.drivers[0].key}, ${change(e.drivers[0].deltaCents)}` : "None"} mark={e.drivers?.[0] ? "recorded" : "absent"} />
            </dl>
            <AnswerText a={e} prefix={v.citePrefix} />
          </div>
        ))}
      </section>
    ),
    sources: evidence.length > 0 && (
      <section className="sec" aria-labelledby="ev-h">
        <h2 id="ev-h">
          {v.sources}
          <span className="sec-sub">
            {evidence.length} {evidence.length === 1 ? "query result" : "query results"} · {evidence.filter((e) => e.cited).length} cited in the answer
          </span>
        </h2>
        <div className="ev">
          {evidence.map((e) => (
            <div key={e.ref}>
              <div className="h">
                <b>
                  <span className="cite">{e.ref}</span> {e.title}
                </b>
                <span className="ev-tags">
                  <span className="src">{e.cited ? "Cited" : "Not cited"}</span>
                </span>
              </div>
              <span>{e.body}</span>
              <details>
                <summary>Raw Output · {e.source}</summary>
                <pre className="detail">{String(raw.get(e.ref)?.excerpt ?? "")}</pre>
              </details>
            </div>
          ))}
        </div>
      </section>
    ),
    followup: f && (f.canAsk || f.followUps.length > 0) && (
      <section className="sec" aria-labelledby="fu-h">
        <h2 id="fu-h">
          Follow-Up Questions{" "}
          <span className="sec-sub">
            {f.followUps.length} of {f.followUpLimit} asked
            {f.openUntil ? ` · open until ${dateTime(f.openUntil)}` : ""}
          </span>
        </h2>
        {f.followUps.length > 0 && (
          <ul className="rules">
            {f.followUps.map((q, i) => (
              <RuleLine key={`${q.at}-${i}`} tone="note" label="Asked:">
                “{q.question}” <span className="muted">· {q.asker ?? "someone"}, {dateTime(q.at)}</span>
              </RuleLine>
            ))}
          </ul>
        )}
        {f.canAsk && summary.temporalStatus === "RUNNING" && <AskFollowUp workflowId={summary.workflowId} left={f.followUpsLeft} onChanged={onChanged} />}
      </section>
    ),
    legend: <MarkLegend ruleName={v.ruleName} />,
    stops: (
      <section className="sec" aria-labelledby="why-h">
        <h2 id="why-h">{summary.needsPerson ? "Why This Is with You" : "Routing"}</h2>
        <p className="muted terms-line">
          Fixed rules decide this, not the model: every recommendation ({(agent.approval?.alwaysFor ?? []).map((x) => titleCase(REC_TYPE[x] ?? x)).join(", ")}) needs a person, and the agent changes nothing itself.
        </p>
        <ul className="rules">
          {summary.needsPerson && (
            <RuleLine label="Rule requiring a person:">
              {proposed.length} {proposed.length === 1 ? "recommendation waits" : "recommendations wait"} for a decision, about {cents(savingWaiting)} a month. The answer is already out; deciding never holds it back.
            </RuleLine>
          )}
          {s.status === "blocked" && (
            <RuleLine tone="crit" label="Stopped:">
              {(s.reasons ?? []).map((r: string) => plain(r)).join("; ") || "A guardrail stopped the run"}.
            </RuleLine>
          )}
          {s.status === "declined" && (
            <RuleLine tone="note" label="Note:">
              Declined: {(s.reasons ?? []).map((r: string) => plain(r)).join("; ")}.
            </RuleLine>
          )}
          {a && (
            <RuleLine tone={a.reconciled ? "pass" : "crit"} label={a.reconciled ? "Passed:" : "Failed:"}>
              {a.reconciled ? "The drivers and everything else add up to the total change, to the cent." : "The drivers did not add up to the total change."}
            </RuleLine>
          )}
          {a && s.status !== "blocked" && (
            <RuleLine tone="pass" label="Passed:">
              Tag values and resource names were screened for hidden instructions. Passed.
            </RuleLine>
          )}
          {a && (
            <RuleLine tone="pass" label="Passed:">
              Every amount in the answer was filled in from a query result, never typed by the model.
            </RuleLine>
          )}
        </ul>
        {writes.length > 0 && (
          <>
            <h3>Records Written</h3>
            <ul className="rules">
              {writes.map((w) => (
                <WriteLine key={`${w.ref}@${w.at}`} w={w} />
              ))}
            </ul>
          </>
        )}
      </section>
    ),
    run: (
      <section className="sec" aria-labelledby="run-h">
        <h2 id="run-h">This Run</h2>
        <dl className="kv">
          <KvRow k="Tool calls" v={calls.length} mark="totalled" />
          <KvRow k="Model cost" v={costText(summary)} mark="totalled" />
          <KvRow k="Answers" v={(s.answers ?? []).length} mark="recorded" />
          <KvRow k="Query results" v={(s.evidence ?? []).length} mark="recorded" />
          {s.reviewer && <KvRow k="Decided by" v={s.reviewer} />}
          {s.promptVersion && <KvRow k="Prompt version" v={s.promptVersion} className="mono" />}
        </dl>
        <SkillsUsed versions={s.skillVersions} />
      </section>
    ),
  };

  const waitingSince = timeline.find((t) => t.state === "now")?.at ?? summary.startedAt;
  const owners = [...new Set(proposed.map((r) => r.team).filter(Boolean))].join(", ");
  return (
    <>
      <main className="page" aria-labelledby="case-h">
        <div className="sheet">
          <SheetHead
            title={<span id="case-h">{f?.question ?? s.question ?? summary.title}</span>}
            prepared={preparedLine({ deadline, summary, outcome })}
            refLine={`${v.case} ${summary.ref}`}
            refSub={<span className={`tag ${tagClass}${summary.needsPerson ? " solid" : ""}`}>{summary.needsPerson ? `Needs Decision · Waiting ${ago(waitingSince)}` : tagText}</span>}
          />
          <dl className="meta">
            {a && <Fact k="Change (compare_periods)" v={change(a.headline?.deltaCents)} mark="recorded" />}
            {scope?.current && <Fact k="Period" v={`${span(scope.current)}${scope.comparison ? ` against ${span(scope.comparison)}` : ""}`} mark="recorded" />}
            {a && <Fact k="Reconciled" v={a.reconciled ? "Yes, to the cent" : "No"} mark="rule" />}
            {scope && <Fact k="Scope" v={`${scope.metric}${filters ? ` · ${filters}` : ""}`} />}
            {(f?.asker ?? s.asker) && <Fact k="Asked By" v={String(f?.asker ?? s.asker)} />}
          </dl>

          {outcome && <OutcomeBand outcome={outcome} decision={detail.decision} current={summary.workflowId} />}

          <StepStrip steps={steps} chapters={chapters} />

          <SheetColumns layout={layout} blocks={blocks} />

          <AuditTrail state={s} calls={calls.length} sourcesLabel={v.sources} caseWord={v.case} />
        </div>
      </main>

      {summary.needsPerson && (
        <ReviewBar
          key={`${summary.workflowId}/${s.draftVersion}`}
          workflowId={summary.workflowId}
          me={me}
          approveLabel={v.approve}
          specialist={v.specialist}
          sendBackHint={v.sendBackHint}
          sendBackLabel="Reject Recommendations"
          sendBackShort="Reject"
          sendBackField="Reason for Rejecting"
          ifApprove={approveEffect(proposed, savingWaiting)}
          ifSendBack={REJECT_EFFECT}
          sendBackPresets={["The machines are still needed", "The owners are already handling this", "The saving is too small to act on"]}
          approveFacts={[
            ["Recommendations", proposed.map((r) => `${REC_TYPE[r.type] ?? titleCase(r.type)}: ${r.resourceName}`).join("; ")],
            ["Monthly Saving", `${cents(savingWaiting)} (estimate_savings)`],
            ...(owners ? ([[v.counterparty, owners]] as Array<[string, string]>) : []),
            ["Changes Made by the Agent", "None"],
          ]}
          onChanged={onChanged}
        />
      )}
    </>
  );
}

/** Ask an open case a follow-up question (the workflow's "ask" update); the answer comes back on this page. */
function AskFollowUp({ workflowId, left, onChanged }: { workflowId: string; left: number; onChanged: () => void }) {
  const [question, setQuestion] = useState("");
  const [state, setState] = useState<{ busy?: boolean; error?: string; sent?: boolean }>({});
  const q = question.trim();
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (state.busy || q.length < 3) return;
        setState({ busy: true });
        postJson(`/api/cases/${workflowId}/ask`, { question: q })
          .then(() => {
            setQuestion("");
            setState({ sent: true });
            onChanged();
          })
          .catch((err: Error) => setState({ error: err.message }));
      }}
    >
      <h3>
        <label htmlFor="ask">Ask a Follow-Up</label>
      </h3>
      <div className="steer">
        <input id="ask" type="text" maxLength={600} value={question} onChange={(e) => setQuestion(e.target.value)} placeholder="e.g. Break that down by environment" />
        <button type="submit" className="btn" disabled={q.length < 3 || state.busy}>
          {state.busy ? "Sending…" : "Ask"}
        </button>
      </div>
      {state.error ? (
        <span className="form-error" role="alert">
          The question was not taken: {state.error}. Your text is kept.
        </span>
      ) : state.sent ? (
        <span className="muted" role="status">
          Asked. The agent answers it on this page with the same scope and evidence so far.
        </span>
      ) : (
        <span className="muted">
          {left} more {left === 1 ? "question" : "questions"} on this case. It reuses the scope and evidence so far.
        </span>
      )}
    </form>
  );
}

/** The Cost Sentinel's agent-page actions: ask a question, and (demo deployments only) the sample question. */
export function FinopsActions({ agent, demoControls, onNav, onRunning }: ActionProps) {
  const [question, setQuestion] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ text: string; error?: boolean }>();
  const q = question.trim();
  const valid = q.length >= 3 && q.length <= 600;
  return (
    <form
      className="brief-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (busy || !valid) return;
        setBusy(true);
        setMsg(undefined);
        postJson<{ workflowId: string }>(`/api/agents/${agent.id}/questions`, { question: q })
          .then((res) => {
            setQuestion("");
            onRunning();
            onNav(caseHash(agent.id, res.workflowId));
          })
          .catch((err: Error) => setMsg({ text: `The question was not asked: ${err.message}.`, error: true }))
          .finally(() => setBusy(false));
      }}
    >
      <label htmlFor="cost-question" className="sr">
        Question about cloud spend
      </label>
      <input id="cost-question" type="text" className="search" maxLength={600} value={question} placeholder="A question about cloud spend, e.g. Why did spend jump last week?" onChange={(e) => setQuestion(e.target.value)} />
      <button type="submit" className="btn sm primary" disabled={busy || !valid} aria-describedby="cost-question-hint">
        {busy ? "Asking…" : "Ask a Question"}
      </button>
      {demoControls && (
        <button
          type="button"
          className="btn sm"
          title="Ask the sample question: why ml-research spend went up over the last two weeks"
          onClick={() =>
            void postJson<{ workflowId: string }>("/api/demo/finops-sample", {})
              .then((res) => onNav(caseHash(agent.id, res.workflowId)))
              .catch((err: Error) => setMsg({ text: `The sample question was not asked: ${err.message}.`, error: true }))
          }
        >
          ▶ Ask the Sample Question
        </button>
      )}
      <span id="cost-question-hint" className={msg?.error ? "form-error inline" : "muted"} role={msg?.error ? "alert" : undefined} style={{ fontSize: 13.5 }}>
        {msg?.text ?? "The agent reads the billing data through governed queries, explains what moved and why, and proposes fixes for idle or oversized machines for a person to approve."}
      </span>
    </form>
  );
}

/** What the Cost Sentinel's empty case list says. */
export function FinopsEmpty({ demoControls }: { demoControls: boolean }) {
  return <>No questions yet. Ask one with Ask a Question above{demoControls ? ", or Ask the Sample Question" : ""}. Each question is one case, and stays open for follow-up questions after its answer.</>;
}
