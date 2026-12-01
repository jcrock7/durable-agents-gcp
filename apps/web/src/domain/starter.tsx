import { useState, type ReactNode } from "react";
import { caseHash } from "../routes.js";
import { caseTag, cents, costText, plain, postJson, titleCase, usd, type AnyState } from "../api.js";
import { clock, StepStrip, stepTime, type Step } from "../StepStrip.js";
import { AuditTrail, callsBetween, Fact, KvRow, preparedLine, ReviewBar, RuleLine, StepCalls, type ActionProps, type CaseProps } from "../CaseParts.js";
import { SheetColumns, SheetHead } from "../sheet.js";
import { vocab } from "../vocab.js";

// The starter agent's case sheet, built from shared parts only (like research-summarize.tsx).
// pnpm create-agent copies it for each new agent; change the words and blocks to fit that agent's cases.
export function StarterCase({ detail, agent, me, onChanged }: CaseProps) {
  const { summary } = detail;
  const s = detail.state!;
  const [tagClass, tagText] = caseTag(summary);
  const v = vocab(agent);
  const timeline: AnyState[] = s.timeline ?? [];
  const sources: AnyState[] = s.sources ?? [];
  const usage: AnyState[] = s.usage ?? [];
  // Every MCP tool call the case made (ADR-0020), shown per step and in the audit trail.
  const calls: AnyState[] = s.toolCalls ?? [];
  const item: AnyState | undefined = s.item;
  const proposal: AnyState | undefined = s.proposal;
  // Why a person is needed, in the agent's words (its registry `reasons`); the raw codes when the API sent none.
  const reasons: Array<{ key: string; text: string }> = detail.personReasons?.length
    ? detail.personReasons.map((p) => ({ key: p.rule ?? p.label, text: p.label }))
    : ((s.route?.reasons ?? []) as string[]).map((r) => ({ key: r, text: plain(r) }));
  const deadline = summary.needsPerson ? detail.deadline : undefined;
  const steps: Step[] = timeline.map((t, i) => {
    const mine = t.state === "now" && summary.needsPerson;
    const stepCalls = callsBetween(timeline, calls, i);
    return {
      title: mine ? "Your Decision" : titleCase(t.name),
      result: mine ? "Nothing is recorded until you approve" : plain(String(t.detail ?? "")),
      time: stepTime(timeline as Array<{ at: string; state?: string }>, i),
      now: t.state === "now",
      detail: [
        { label: "When", body: <span>{clock(t.at)}</span> },
        { label: "Result", body: <span>{plain(String(t.detail ?? "")) || "Done."}</span> },
        ...(stepCalls.length ? [{ label: "What Ran", body: <StepCalls calls={stepCalls} writes={detail.writes ?? []} /> }] : []),
      ],
    };
  });
  const layout = agent.layout?.case ?? { main: ["proposal", "sources"], margin: ["figures", "stops", "run"] };
  const blocks: Record<string, ReactNode> = {
    proposal: (
      <section className="sec" aria-labelledby="prop-h">
        <h2 id="prop-h">
          {v.proposal} {proposal && <span className="sec-sub">version {proposal.version}</span>}
        </h2>
        {proposal ? (
          <>
            <p className="rec">
              <b>{titleCase(String(proposal.outcome))}.</b> {plain(String(proposal.rationale ?? ""))}
            </p>
            {(proposal.citedFields ?? []).length > 0 && <p className="muted">Based on: {(proposal.citedFields as string[]).join(", ")}</p>}
          </>
        ) : (
          <p className="muted">No proposal yet.</p>
        )}
      </section>
    ),
    sources: sources.length > 0 && (
      <section className="sec" aria-labelledby="src-h">
        <h2 id="src-h">
          {v.sources} <span className="sec-sub">{sources.length} read</span>
        </h2>
        <ul className="src-list">
          {sources.map((src) => (
            <li key={src.id}>
              <span className="cite">{src.id}</span>
              {src.label}
            </li>
          ))}
        </ul>
      </section>
    ),
    figures: item && (
      <section className="sec" aria-labelledby="fig-h">
        <h2 id="fig-h">{v.figures}</h2>
        <dl className="kv">
          <KvRow k="Item" v={item.id} />
          <KvRow k="Requester" v={item.requester} />
          <KvRow k="Category" v={titleCase(String(item.category))} />
          <KvRow k="Amount" v={cents(item.amountCents)} />
        </dl>
      </section>
    ),
    stops: reasons.length > 0 && (
      <section className="sec" aria-labelledby="stops-h">
        <h2 id="stops-h">{v.ruleStops}</h2>
        <ul className="rules">
          {reasons.map((r) => (
            <RuleLine key={r.key} tone="note" label="Rule:">
              {r.text}
            </RuleLine>
          ))}
        </ul>
      </section>
    ),
    run: (
      <section className="sec" aria-labelledby="run-h">
        <h2 id="run-h">This Run</h2>
        <dl className="kv">
          <KvRow k="Model cost" v={costText(summary)} />
          {usage.map((u, i) => (
            <KvRow key={i} k={u.step} v={usd(u.costUsd ?? 0, 4)} />
          ))}
          {s.decision && <KvRow k="Decided by" v={`${s.decision.by}: ${s.decision.outcome}`} />}
        </dl>
      </section>
    ),
  };
  const title = proposal ? `${s.itemId} · ${titleCase(String(proposal.outcome))}` : String(s.itemId ?? summary.title);
  return (
    <>
      <main className="page" aria-labelledby="case-h">
        <div className="sheet">
          <SheetHead
            title={<span id="case-h">{summary.needsPerson ? `Approve the proposal for ${s.itemId}?` : title}</span>}
            prepared={preparedLine({ deadline, summary })}
            refLine={`${v.case} ${summary.ref || summary.workflowId}`}
            refSub={<span className={`tag ${tagClass}${summary.needsPerson ? " solid" : ""}`}>{summary.needsPerson ? "Needs Decision" : tagText}</span>}
          />
          <dl className="meta">
            <Fact k="Item" v={String(s.itemId ?? "–")} />
            <Fact k="Amount" v={cents(item?.amountCents)} />
            <Fact k="Model Cost" v={costText(summary)} />
          </dl>
          <StepStrip steps={steps} />
          <SheetColumns layout={layout} blocks={blocks} />

          <AuditTrail state={s} calls={calls.length} sourcesLabel={v.sources} caseWord={v.case} />
        </div>
      </main>
      {summary.needsPerson && (
        <ReviewBar
          workflowId={summary.workflowId}
          me={me}
          approveLabel={v.approve}
          specialist={v.specialist}
          sendBackHint={v.sendBackHint}
          escalateHint={v.escalateHint}
          ifApprove="the agent records the decision and the case finishes."
          ifSendBack="the agent revises the proposal using your feedback and brings a new version back to you."
          ifEscalate="the case ends with a specialist and nothing is recorded."
          onChanged={onChanged}
        />
      )}
    </>
  );
}

/** The agent-page action: start the sample case on ITEM-0001 (demo deployments only). */
export function StarterActions({ agent, demoControls, onNav }: ActionProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  if (!demoControls) return null;
  return (
    <div className="brief-form">
      <button
        type="button"
        className="btn sm primary"
        disabled={busy}
        title="Start a case on the sample item, ITEM-0001"
        onClick={() => {
          setBusy(true);
          setError(undefined);
          postJson<{ workflowId: string }>("/api/demo/starter-sample", {})
            .then((r) => onNav(caseHash(agent.id, r.workflowId)))
            .catch((err: Error) => setError(`The sample case did not start: ${err.message}.`))
            .finally(() => setBusy(false));
        }}
      >
        {busy ? "Starting…" : "Start Sample Case"}
      </button>
      {error && (
        <span className="form-error inline" role="alert">
          {error}
        </span>
      )}
    </div>
  );
}

/** What the empty case list says. */
export function StarterEmpty({ demoControls }: { demoControls: boolean }) {
  return (
    <>
      No cases yet.{" "}
      {demoControls ? (
        "Start one with Start Sample Case above."
      ) : (
        <>
          Start one from the command line with <code className="mono">temporal workflow start --type reviewStarterCase</code>.
        </>
      )}
    </>
  );
}
