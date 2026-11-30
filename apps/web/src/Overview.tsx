import { ago, cents, duration, plain, titleCase, usd, type Agent, type AgentOverview, type Mission } from "./api.js";
import { nextStep } from "./CaseTable.js";
import { ranNote } from "./evals.js";
import { niceMax, OutcomeChart, OutcomeKey } from "./OutcomeChart.js";
import { caseHash } from "./routes.js";
import { SheetHead } from "./sheet.js";
import { vocab } from "./vocab.js";

/** The landing page for every agent: today's numbers, one panel per live agent on a shared scale, then the decisions and stops. */
export function Overview(props: { mission?: Mission; agents: Agent[] }) {
  const { mission: m, agents } = props;
  const name = (id: string) => agents.find((a) => a.id === id)?.name ?? id;
  if (!m) return <div className="sheet"><p className="empty">Loading the overview…</p></div>;

  // Oldest first: the decision closest to its deadline leads.
  const waiting = m.runs.filter((r) => r.needsPerson).sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  const live = agents.filter((a) => a.built);
  const planned = agents.filter((a) => !a.built);
  const down = m.platform.filter((p) => p.ok === false);
  const healthy = m.platform.filter((p) => p.ok).length + m.servers.filter((s) => s.replicas > 0 && s.ready >= s.replicas).length;
  const systems = m.platform.length + m.servers.length;
  const refOf = (workflowId: string) => m.runs.find((r) => r.workflowId === workflowId)?.ref ?? workflowId.toUpperCase();
  const k = m.kpis;
  const v = m.value;
  const floor = v?.rateFloor ?? 10;

  // Neutral Portal Rule: this screen lists every agent's work, so it uses neutral words only (vocab() with no agent).
  const n = vocab();
  const per = new Map((m.agents ?? []).map((a) => [a.agentId, a]));
  const max = niceMax(Math.max(0, ...(m.agents ?? []).flatMap((a) => a.days.map((d) => d.auto + d.decided + d.waiting + d.stopped + d.open))));

  // Closed without a person, across the agents where it can happen (some agents have every case reviewed by design).
  const rated = (m.agents ?? []).filter((a) => !a.alwaysReviewed);
  const closed = rated.reduce((s, a) => s + a.closed, 0);
  const closedAlone = rated.reduce((s, a) => s + a.closedWithoutPerson, 0);
  const reviewedByDesign = (m.agents ?? []).filter((a) => a.alwaysReviewed).map((a) => name(a.agentId));
  const oldest = waiting[0];
  const spentPct = k.budgetUsd ? Math.min(100, Math.round((100 * k.spendUsd) / k.budgetUsd)) : null;

  const stops = m.events.filter((e) => e.kind !== "Override");
  const overrides = m.events.filter((e) => e.kind === "Override");
  // The same rule stopping the same agent the same way reads as one entry with its cases, newest first.
  type Event = (typeof m.events)[number];
  const grouped = (rows: Event[]) => {
    const groups = new Map<string, Event[]>();
    for (const e of [...rows].sort((a, b) => b.at.localeCompare(a.at))) {
      const key = `${e.kind}\u0000${e.agentId}\u0000${e.text}`;
      groups.set(key, [...(groups.get(key) ?? []), e]);
    }
    return [...groups.values()];
  };
  const SHOWN = 4;
  const list = (rows: Event[]) => (
    <ul className="stops">
      {grouped(rows).map((g) => {
        const e = g[0]!;
        const cases = g.filter((x) => x.workflowId);
        // Stop-red only where a rule stopped the agent outright; thresholds, budgets, the allow-list and overrides are notes.
        const tone = e.kind === "Allow-list" || e.kind === "Budget" || e.kind === "Threshold" || e.kind === "Override" ? "note" : "crit";
        return (
          <li key={`${e.kind}-${e.agentId}-${e.text}`} className={tone}>
            <div>
              <b>{e.kind === "Override" ? "Approved against policy." : `${e.kind}.`}</b> {plain(e.text)}
            </div>
            <div className="stop-meta">
              {name(e.agentId)}
              {cases.length > 1 ? ` · ${cases.length} cases: ` : cases.length === 1 ? " · " : ""}
              {cases.slice(0, SHOWN).map((x, i) => (
                <span key={x.workflowId + i}>
                  {i > 0 && ", "}
                  <a href={caseHash(x.agentId, x.workflowId)}>
                    {cases.length === 1 ? "Case " : ""}
                    {refOf(x.workflowId)}
                  </a>
                </span>
              ))}
              {cases.length > SHOWN && ` and ${cases.length - SHOWN} more`}
              {" · "}
              {g.length > 1 ? "latest " : ""}
              {ago(e.at)} ago
            </div>
          </li>
        );
      })}
    </ul>
  );
  const jump = (id: string) => document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" });
  const today = new Date().toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });

  return (
    <div className="sheet">
      <SheetHead
        title={`Agent Operations, ${today}`}
        prepared="Every number here comes from an agent run. You make the decisions."
        refLine={`${live.length} ${live.length === 1 ? "agent" : "agents"} live · ${planned.length} on the roadmap`}
        refSub="Charts cover the last 7 days"
      />

      <section className="sec" aria-labelledby="ov-glance">
        <h2 id="ov-glance" className="sr">
          Today at a Glance
        </h2>
        <div className="glance">
          <div className={`gk${k.needPerson ? " act" : ""}`}>
            <span className="gk-name">Decisions waiting</span>
            <span className="gk-val">{k.needPerson}</span>
            <span className="gk-cov">
              {k.oldestWaitingSince ? (
                <>
                  Oldest <b>{ago(k.oldestWaitingSince)}</b>
                  {oldest ? `, ${name(oldest.agentId)}` : ""}
                </>
              ) : (
                "Nothing is waiting on you"
              )}
            </span>
            {oldest && (
              <a className="gk-link" href={caseHash(oldest.agentId, oldest.workflowId)}>
                Review the oldest ›
              </a>
            )}
          </div>
          <div className="gk">
            <span className="gk-name">Running now</span>
            <span className="gk-val">{k.running}</span>
            <span className="gk-cov">
              {k.waitingOnOthers} waiting on someone else
            </span>
          </div>
          <div className="gk">
            <span className="gk-name">Closed without a person</span>
            <span className="gk-val">{closed >= floor ? `${Math.round((100 * closedAlone) / closed)}%` : `${closedAlone} of ${closed}`}</span>
            <span className="gk-cov">
              {closed >= floor ? `${closedAlone} of ${closed} closed cases` : `Closed cases; a rate from ${floor}`}
              {reviewedByDesign.length > 0 && `; ${reviewedByDesign.join(" and ")} not counted, a person approves all ${reviewedByDesign.length === 1 ? "its" : "their"} work`}
            </span>
          </div>
          <div className="gk">
            <span className="gk-name">Stopped by a rule</span>
            <span className="gk-val">{k.stoppedByRule24h}</span>
            <span className="gk-cov">Blocked or handed to a specialist in the last 24 hours</span>
            {stops.length > 0 && (
              <button type="button" className="link-btn gk-link" onClick={() => jump("ov-stops")}>
                See the stops ›
              </button>
            )}
          </div>
          <div className="gk">
            <span className="gk-name">Model spend</span>
            <span className="gk-val">
              {usd(k.spendUsd)}
              {k.budgetUsd > 0 && <small>of {usd(k.budgetUsd)}</small>}
            </span>
            {spentPct != null && (
              <div className={`track${spentPct >= 90 ? " hot" : ""}`} role="img" aria-label={`${spentPct}% of the budget used`}>
                <div style={{ width: `${spentPct}%` }} />
              </div>
            )}
            <span className="gk-cov">{spentPct != null ? `${spentPct}% of this budget period` : "No budget recorded"}</span>
          </div>
        </div>
      </section>

      {live.length > 0 && (
        <section className="sec" aria-labelledby="ov-agents">
          <h2 id="ov-agents">
            Agents <span className="sec-sub">one scale for every agent, so their charts compare directly</span>
          </h2>
          {m.agents && <OutcomeKey />}
          <div className="agent-panels">
            {live.map((a) => (
              <AgentPanel key={a.id} agent={a} o={per.get(a.id)} max={max} firstWaiting={waiting.find((r) => r.agentId === a.id)} value={a.approval?.amountCents != null ? v : undefined} floor={floor} />
            ))}
          </div>
        </section>
      )}

      <div className="sheet-cols">
        <div className="sheet-main">
          <section className="sec" aria-labelledby="ov-needs">
            <h2 id="ov-needs">
              Decisions Waiting on You
              <span className="sec-sub">{waiting.length ? `${waiting.length}, oldest first · nothing is written until you decide` : "none"}</span>
            </h2>
            {waiting.length === 0 ? (
              <p className="all-clear">Nothing is waiting for a decision.</p>
            ) : (
              <ul className="dq">
                {waiting.slice(0, 5).map((r) => (
                  <li key={r.workflowId}>
                    <span className="dq-mark" aria-hidden="true" />
                    <div className="dq-what">
                      <b>{r.agentId === "research-summarize" || !r.amountCents ? `“${r.title}”` : <>{titleCase(r.title.split(" · ").slice(1).join(" · ")) || r.title} <span className="nowrap">· Case {r.ref}</span></>}</b>
                      <span>
                        {name(r.agentId)}
                        {r.vendorName ? ` · ${r.vendorName}` : ""} · {r.agentId === "research-summarize" ? "the brief is not final until you approve it" : nextStep(r)}
                      </span>
                    </div>
                    <span className="dq-amt">
                      {r.amountCents ? <b>{cents(Math.abs(r.amountCents))}</b> : null}
                      <span>waiting {ago(r.startedAt)}</span>
                    </span>
                    <a className="btn primary" href={caseHash(r.agentId, r.workflowId)}>
                      Review<span className="sr"> Case {r.ref}</span>
                    </a>
                  </li>
                ))}
              </ul>
            )}
            {waiting.length > 5 && (
              <a className="more" href="#/cases/needs">
                All {waiting.length} decisions ›
              </a>
            )}
          </section>

          <section className="sec" aria-labelledby="ov-events" id="ov-stops">
            <h2 id="ov-events">
              {n.ruleStops}
              <span className="sec-sub">guardrails, fraud flags, the allow-list, approval lines and budgets, newest first</span>
            </h2>
            {stops.length === 0 ? <p className="all-clear">No rule stopped an agent in the recent runs.</p> : list(stops)}
          </section>
          {overrides.length > 0 && (
            <section className="sec" aria-labelledby="ov-overrides">
              <h2 id="ov-overrides">
                Overrides <span className="sec-sub">approvals given against the policy, each with the reason recorded</span>
              </h2>
              {list(overrides)}
            </section>
          )}
        </div>

        <div className="sheet-margin">
          <section className="sec" aria-labelledby="ov-spend">
            <h2 id="ov-spend">
              Spend by Agent <span className="sec-sub">this budget period</span>
            </h2>
            <ul className="spend-rows">
              {live.map((a) => {
                const p = a.spend?.budgetUsd ? Math.min(100, Math.round((100 * a.spend.spentUsd) / a.spend.budgetUsd)) : null;
                const o = per.get(a.id);
                return (
                  <li key={a.id}>
                    <span>{a.name}</span>
                    <b>{a.spend ? (a.spend.budgetUsd ? `${usd(a.spend.spentUsd)} of ${usd(a.spend.budgetUsd)}` : usd(a.spend.spentUsd)) : "Not recorded"}</b>
                    {p != null && (
                      <div className={`track${p >= 90 ? " hot" : ""}`} role="img" aria-label={`${p}% of the budget used`}>
                        <div style={{ width: `${p}%` }} />
                      </div>
                    )}
                    <small>{o?.costPerCaseUsd != null ? `${usd(o.costPerCaseUsd, 4)} a case` : "Cost per case not recorded"}</small>
                  </li>
                );
              })}
            </ul>
          </section>

          <section className="sec" aria-labelledby="ov-health">
            <h2 id="ov-health">
              System Health <span className="sec-sub">{down.length ? `${down.length} down` : `${healthy} of ${systems} healthy`}</span>
            </h2>
            <div className="health-strip" role="img" aria-label={`${healthy} of ${systems} systems healthy`}>
              {[...m.platform.map((p) => (p.ok === null ? "unknown" : p.ok ? "ok" : "down")), ...m.servers.map((s) => (s.replicas > 0 && s.ready >= s.replicas ? "ok" : s.ready > 0 ? "unknown" : "down"))].map((s, i) => (
                <i key={i} className={s} />
              ))}
            </div>
            <p className="muted">The platform, the gateway and {m.servers.length} tool servers. Details open from System Health in the left nav.</p>
          </section>

          {planned.length > 0 && (
            <section className="sec" aria-labelledby="ov-road">
              <h2 id="ov-road">On the Roadmap</h2>
              <div className="road">
                {planned.map((a) => (
                  <a key={a.id} title={a.purpose} href={`#/agent/${a.id}`}>
                    {a.name}
                  </a>
                ))}
              </div>
            </section>
          )}
        </div>
      </div>
    </div>
  );
}

/** One live agent: what waits on you, its last 7 days on the shared scale, and its headline numbers. Every panel has the same shape. */
function AgentPanel({ agent: a, o, max, firstWaiting, value, floor }: { agent: Agent; o?: AgentOverview; max: number; firstWaiting?: Mission["runs"][number]; value?: Mission["value"]; floor: number }) {
  // Neutral Portal Rule: the Overview lists every agent, so the panels use neutral words too.
  const words = vocab();
  const count = o?.waiting ?? a.needsPerson;
  const runs = o ? o.days.reduce((s, d) => s + d.auto + d.decided + d.waiting + d.stopped + d.open, 0) : null;
  const spent = a.spend?.budgetUsd ? Math.min(100, Math.round((100 * a.spend.spentUsd) / a.spend.budgetUsd)) : null;
  const closedRate = !o
    ? ["Not recorded"]
    : o.alwaysReviewed
      ? ["Not applicable", `a person approves every ${words.case.toLowerCase()}`]
      : o.closedWithoutPersonPct != null
        ? [`${o.closedWithoutPersonPct}%`, `${o.closedWithoutPerson} of ${o.closed} closed`]
        : [`${o.closedWithoutPerson} of ${o.closed}`, `closed; a rate from ${floor}`];

  return (
    <article className="agent-panel" aria-labelledby={`ap-${a.id}`}>
      <div className="ap-head">
        <div className="ap-title">
          <h3 id={`ap-${a.id}`}>
            <a href={`#/agent/${a.id}`}>{a.name}</a>
          </h3>
          <p>{a.purpose}</p>
        </div>
        <div className="ap-wait">
          <span className={count ? "n" : "n zero"}>{count}</span>
          <span className="what">
            <b>
              {count === 1 ? words.case.toLowerCase() : words.cases.toLowerCase()} waiting on you
            </b>
            {count > 0 && o?.oldestWaitingSince ? `oldest ${ago(o.oldestWaitingSince)}${o.waitingAmountCents ? ` · ${cents(o.waitingAmountCents)} in total` : ""}` : count ? "" : a.running ? `${a.running} running` : "nothing waiting"}
          </span>
          {count > 0 && (
            <a className="btn primary sm" href={firstWaiting ? caseHash(a.id, firstWaiting.workflowId) : `#/agent/${a.id}`}>
              Review<span className="sr"> {a.name}</span>
            </a>
          )}
        </div>
      </div>
      <div className="ap-chart">
        <div className="ap-chart-title">
          Runs per day{" "}
          <span>{runs == null ? "Not recorded" : `${o!.capped ? "at least " : ""}${runs} in 7 days`}</span>
        </div>
        {o ? <OutcomeChart name={a.name} days={o.days} max={max} /> : <p className="muted">The API in use is older than this portal: redeploy it to see this chart.</p>}
      </div>
      <dl className="ap-facts">
        <dt>Closed without a person</dt>
        <dd>
          {closedRate[0]}
          {closedRate[1] && <small>{closedRate[1]}</small>}
        </dd>
        <dt>Median time to proposal</dt>
        <dd>{o?.medianSecondsToProposal != null ? duration(o.medianSecondsToProposal) : "Not recorded"}</dd>
        <dt>Evals passed</dt>
        <dd>
          {a.evals ? a.evals.rate : "Not run"}
          {a.evals && <small>{[a.evals.set === "tuned" ? "tuned set" : "held-out set", `${a.evals.passed} of ${a.evals.total}`, ranNote(a.evals)].filter(Boolean).join(", ")}</small>}
        </dd>
        {value && value.closed > 0 && (
          <>
            <dt>Value closed</dt>
            <dd>
              {cents(value.invoiceValueProcessedCents)}
              <small>
                across {value.closed} closed {value.closed === 1 ? words.case.toLowerCase() : words.cases.toLowerCase()}
              </small>
            </dd>
          </>
        )}
        <dt>Budget</dt>
        <dd>
          {a.spend ? (a.spend.budgetUsd ? `${usd(a.spend.spentUsd)} of ${usd(a.spend.budgetUsd)}` : usd(a.spend.spentUsd)) : "Not recorded"}
          {spent != null && (
            <span className={`track${spent >= 90 ? " hot" : ""}`} role="img" aria-label={`${spent}% of the budget used`}>
              <span style={{ width: `${spent}%` }} />
            </span>
          )}
        </dd>
      </dl>
      <a className="ap-open" href={`#/agent/${a.id}`}>
        Open {a.name} ›
      </a>
    </article>
  );
}
