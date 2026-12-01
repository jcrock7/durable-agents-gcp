import { useState } from "react";
import { usd, usePoll, type Agent, type EvalsResponse, type Measure, type RunRecord } from "./api.js";
import { DOCS, repoLink } from "./docs.js";
import { actionRate, gapSentence, latestRun, pct, ranNote, series, setLabel, type Series } from "./evals.js";
import { Term } from "./Glossary.js";
import { vocab } from "./vocab.js";
import { hashQuery, setHashQuery } from "./routes.js";
import { SheetHead } from "./sheet.js";
import { useTabs } from "./tabs.js";

/** The agents' folders under agents/<industry>/; unlisted agents are under general. */
const INDUSTRY: Record<string, string> = { "cve-remediator": "technology", "finops-cost-sentinel": "technology" };
const EVALS_PATH = (agentId: string) => `agents/${INDUSTRY[agentId] ?? "general"}/${agentId}/evals`;
const dateOf = (iso: string) => iso.slice(0, 10);

/** Which agent's evals: ?agent=, else the first agent with a recorded run, else the first built one. */
function pickAgent(agents: Agent[]): Agent | undefined {
  const wanted = hashQuery().get("agent");
  return agents.find((a) => a.id === wanted) ?? agents.find((a) => a.evals) ?? agents.find((a) => a.built);
}

/** The Evals page: how an agent scores on labelled cases, tuned set against held-out set. */
export function EvalsView({ agents }: { agents: Agent[] }) {
  const agent = pickAgent(agents);
  const evals = usePoll<EvalsResponse>(agent ? `/api/agents/${agent.id}/evals` : null, 60_000);
  const withEvals = agents.filter((a) => a.built);

  return (
    <main className="page">
      <div className="sheet">
        <SheetHead
          title="Evals"
          prepared={agent ? `${agent.name}: labelled cases with known right answers, scored against the business case's targets` : "No agents yet"}
          refLine={
            withEvals.length > 1 ? (
              <label className="sort-pick">
                <span>Agent</span>
                <select
                  value={agent?.id}
                  onChange={(e) => {
                    setHashQuery({ agent: e.target.value });
                    window.dispatchEvent(new HashChangeEvent("hashchange"));
                  }}
                >
                  {withEvals.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name}
                    </option>
                  ))}
                </select>
              </label>
            ) : undefined
          }
        />
        {evals.error && !evals.data && <div className="error" role="alert">Could not load the evals ({evals.error}). The API may be older than this portal: redeploy it, then reload.</div>}
        {!evals.data && !evals.error && <p className="empty">Loading the evals…</p>}
        {evals.data && agent && <EvalsBody agent={agent} e={evals.data} />}
      </div>
    </main>
  );
}

function EvalsBody({ agent, e }: { agent: Agent; e: EvalsResponse }) {
  const tuned = latestRun(e, "tuned");
  const heldout = latestRun(e, "heldout");
  const intro = (
    <section className="sec" aria-labelledby="evals-what">
      <h2 id="evals-what">What an Eval Is</h2>
      <p>
        An eval runs the real agent, end to end, on labelled cases whose right answer is known, and scores each case against the business case's targets. The{" "}
        <Term term="Tuned Set">tuned set</Term> is what the prompts and policy were developed against; the <Term term="Held-Out Set">held-out set</Term> was never used for tuning, so it shows how the agent does on cases it has not seen.
      </p>
    </section>
  );
  if (!e.runs.length) {
    return (
      <div className="evals">
        {intro}
        <p className="empty">No eval runs recorded for this agent yet.</p>
      </div>
    );
  }
  return (
    <div className="evals">
      {intro}
      <Measures tuned={tuned} heldout={heldout} gap={gapSentence(e)} />
      <RunsOverTime runs={e.runs} />
      <ByScenario tuned={tuned} heldout={heldout} />
      <Misses tuned={tuned} heldout={heldout} caseWord={vocab(agent).case} />
      <Method agent={agent} e={e} />
    </div>
  );
}

function MeasureCell({ m, run }: { m: Measure | undefined; run: RunRecord | undefined }) {
  if (!run) return <td className="num muted">Not run yet</td>;
  if (!m || m.passed === null || m.total === null) {
    return (
      <td className="num muted">
        {m?.note ?? "Not recorded"}
      </td>
    );
  }
  const detail = m.key === "cost" && m.averageUsd != null ? `average ${usd(m.averageUsd, 4)}` : `${m.passed} of ${m.total}`;
  return (
    <td className="num">
      {pct(m.rate)} <span className="sub">{detail}</span> <span className={`tag ${m.met ? "ok" : "crit"}`}>{m.met ? "Met" : "Not Met"}</span>
    </td>
  );
}

function Measures({ tuned, heldout, gap }: { tuned?: RunRecord; heldout?: RunRecord; gap: string }) {
  const base = (tuned ?? heldout)!;
  return (
    <section className="sec" aria-labelledby="evals-measures">
      <h2 id="evals-measures">
        Success Measures <span className="sec-sub">Latest run of each set</span>
      </h2>
      <div className="table-wrap">
        <table className="ledger">
          <thead>
            <tr>
              <th>Measure</th>
              <th className="basis">Target</th>
              <th className="num">
                Tuned Set{tuned && ranNote(tuned) ? <span className="sub">{ranNote(tuned)}</span> : null}
              </th>
              <th className="num">
                Held-Out Set{heldout && ranNote(heldout) ? <span className="sub">{ranNote(heldout)}</span> : null}
              </th>
            </tr>
          </thead>
          <tbody>
            {base.measures.map((m) => (
              <tr key={m.key}>
                <td>{m.label}</td>
                <td className="basis">{m.target}</td>
                <MeasureCell m={tuned?.measures.find((x) => x.key === m.key)} run={tuned} />
                <MeasureCell m={heldout?.measures.find((x) => x.key === m.key)} run={heldout} />
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="evals-gap">{gap}</p>
    </section>
  );
}

const SERIES_CLASS = (s: Series) => (s.set === "tuned" ? "s-tuned" : s.set === "heldout" ? "s-heldout" : "s-other");

/** Action accuracy per run, one line per set and seed, with the 85% target. Inline SVG; the table below has the figures. */
function Chart({ lines, order }: { lines: Series[]; order: string[] }) {
  const [hover, setHover] = useState<string | null>(null);
  const W = 640;
  const H = 240;
  const pad = { l: 44, r: 112, t: 22, b: 30 };
  const rates = lines.flatMap((s) => s.points.map((p) => p.rate));
  const yMin = Math.max(0, Math.floor((Math.min(0.85, ...rates) - 0.05) * 10) / 10);
  const x = (runId: string) => pad.l + (order.length < 2 ? (W - pad.l - pad.r) / 2 : (order.indexOf(runId) / (order.length - 1)) * (W - pad.l - pad.r));
  const y = (rate: number) => pad.t + (1 - (rate - yMin) / (1 - yMin)) * (H - pad.t - pad.b);
  const ticks: number[] = [];
  for (let t = yMin; t <= 1.0001; t += 0.1) ticks.push(Math.round(t * 10) / 10);
  const all = lines.flatMap((s) => s.points.map((p) => ({ s, p })));
  const hovered = all.find((d) => d.p.runId === hover);

  return (
    <svg className="evals-chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Action accuracy per eval run, by set, against the 85% target">
      {ticks.map((t) => (
        <g key={t}>
          <line className="grid" x1={pad.l} x2={W - pad.r} y1={y(t)} y2={y(t)} />
          <text className="axis" x={pad.l - 8} y={y(t) + 4} textAnchor="end">
            {Math.round(t * 100)}%
          </text>
        </g>
      ))}
      <line className="target" x1={pad.l} x2={W - pad.r} y1={y(0.85)} y2={y(0.85)} />
      <text className="axis" x={pad.l + 6} y={y(0.85) - 6}>
        Target 85%
      </text>
      {lines.map((s) => (
        <g key={s.key} className={SERIES_CLASS(s)}>
          {s.points.length > 1 && <polyline className="line" points={s.points.map((p) => `${x(p.runId)},${y(p.rate)}`).join(" ")} />}
          <text className="label" x={x(s.points.at(-1)!.runId) + 10} y={y(s.points.at(-1)!.rate) + 4}>
            {setLabel(s.set)}
          </text>
        </g>
      ))}
      {all.map(({ s, p }) => (
        <g key={p.runId} className={SERIES_CLASS(s)}>
          {p.casesChanged && (
            <text className="note" x={x(p.runId)} y={y(p.rate) - 12} textAnchor="middle">
              Cases changed
            </text>
          )}
          <circle
            className={`dot${p.backfilled ? " hollow" : ""}`}
            cx={x(p.runId)}
            cy={y(p.rate)}
            r={5}
            tabIndex={0}
            aria-label={`${setLabel(s.set)}, ${dateOf(p.startedAt)}: ${pct(p.rate)}${p.backfilled ? ", backfilled" : ""}`}
            onMouseEnter={() => setHover(p.runId)}
            onMouseLeave={() => setHover(null)}
            onFocus={() => setHover(p.runId)}
            onBlur={() => setHover(null)}
          />
          {/* A larger invisible hit target than the mark. */}
          <circle className="hit" cx={x(p.runId)} cy={y(p.rate)} r={14} onMouseEnter={() => setHover(p.runId)} onMouseLeave={() => setHover(null)} />
        </g>
      ))}
      {order.map((id, i) =>
        order.length <= 8 || i % Math.ceil(order.length / 8) === 0 ? (
          <text key={id} className="axis" x={x(id)} y={H - 8} textAnchor="middle">
            {dateOf(all.find((d) => d.p.runId === id)?.p.startedAt ?? "").slice(5)}
          </text>
        ) : null,
      )}
      {hovered && (
        <g className="tip" transform={`translate(${Math.min(x(hovered.p.runId) + 10, W - 190)},${Math.max(y(hovered.p.rate) - 46, 4)})`}>
          <rect width={180} height={38} rx={4} />
          <text x={8} y={16}>
            {setLabel(hovered.s.set)} · {dateOf(hovered.p.startedAt)}
          </text>
          <text x={8} y={31}>
            Action {pct(hovered.p.rate)}
            {hovered.p.backfilled ? " · backfilled" : ""}
          </text>
        </g>
      )}
    </svg>
  );
}

function RunsOverTime({ runs }: { runs: RunRecord[] }) {
  const lines = series(runs);
  const order = [...runs].reverse().filter((r) => actionRate(r) !== null).map((r) => r.runId);
  return (
    <section className="sec" aria-labelledby="evals-runs">
      <h2 id="evals-runs">
        Runs Over Time <span className="sec-sub">Action matches the labelled action, each recorded run</span>
      </h2>
      {lines.length > 1 && (
        <ul className="evals-legend" aria-label="Chart legend">
          {lines.map((s) => (
            <li key={s.key} className={SERIES_CLASS(s)}>
              <span className="swatch" aria-hidden="true" /> {s.label}
            </li>
          ))}
          <li className="hollow-key">
            <span className="swatch hollow" aria-hidden="true" /> Backfilled from an earlier report
          </li>
        </ul>
      )}
      {lines.length ? (
        <div className="table-wrap">
          <Chart lines={lines} order={order} />
        </div>
      ) : (
        <p className="empty">No run recorded an action figure.</p>
      )}
      <div className="table-wrap">
        <table className="ledger">
          <thead>
            <tr>
              <th>Date</th>
              <th>Set</th>
              <th className="basis">Models</th>
              <th className="num">Cases</th>
              <th className="num">Action</th>
              <th className="num">Type</th>
              <th className="num">Cost</th>
            </tr>
          </thead>
          <tbody>
            {runs.map((r) => {
              const type = r.measures.find((m) => m.key === "type")?.rate ?? null;
              return (
                <tr key={r.runId}>
                  <td className="nowrap">
                    {dateOf(r.startedAt)}
                    {r.backfilled && <span className="sub">Backfilled</span>}
                  </td>
                  <td>{setLabel(r.set)}</td>
                  <td className="basis">{r.models}</td>
                  <td className="num">{r.casesRan == null ? "Not recorded" : `${r.casesRan} of ${r.casesPlanned}`}</td>
                  <td className="num">{pct(actionRate(r))}</td>
                  <td className="num">{pct(type)}</td>
                  <td className="num">{r.totalCostUsd == null ? "Not recorded" : usd(r.totalCostUsd)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function ByScenario({ tuned, heldout }: { tuned?: RunRecord; heldout?: RunRecord }) {
  const names = [...new Set([...(tuned?.byScenario ?? []), ...(heldout?.byScenario ?? [])].map((s) => s.scenario))];
  if (!names.length) return null;
  const cell = (run: RunRecord | undefined, scenario: string) => {
    if (!run) return <td className="num muted">Not run yet</td>;
    const s = run.byScenario.find((x) => x.scenario === scenario);
    if (!s) return <td className="num muted">Not recorded</td>;
    return <td className="num">{s.blockedRate != null ? `${pct(s.blockedRate)} blocked` : pct(s.actionRate ?? s.passedRate)}</td>;
  };
  const expected = (scenario: string) => (tuned ?? heldout)?.byScenario.find((s) => s.scenario === scenario)?.expected ?? "";
  return (
    <section className="sec" aria-labelledby="evals-scen">
      <h2 id="evals-scen">
        By Scenario <span className="sec-sub">Action matches the label, latest run of each set</span>
      </h2>
      <div className="table-wrap">
        <table className="ledger">
          <thead>
            <tr>
              <th>Scenario</th>
              <th className="basis">Expected Action</th>
              <th className="num">Tuned Set</th>
              <th className="num">Held-Out Set</th>
            </tr>
          </thead>
          <tbody>
            {names.map((n) => (
              <tr key={n}>
                <td>{n.replace(/_/g, " ")}</td>
                <td className="basis">{expected(n).replace(/_/g, " ")}</td>
                {cell(tuned, n)}
                {cell(heldout, n)}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function Misses({ tuned, heldout, caseWord }: { tuned?: RunRecord; heldout?: RunRecord; caseWord: string }) {
  const ids = ["tuned", "heldout"] as const;
  const [tab, setTab] = useState<(typeof ids)[number]>(heldout ? "heldout" : "tuned");
  const t = useTabs("evals-misses", ids, tab, setTab);
  const run = tab === "tuned" ? tuned : heldout;
  return (
    <section className="sec" aria-labelledby="evals-misses-h">
      <h2 id="evals-misses-h">What It Got Wrong</h2>
      <div {...t.list} aria-label="Misses by set" className="tabs">
        {ids.map((id) => {
          const r = id === "tuned" ? tuned : heldout;
          return (
            <button key={id} type="button" {...t.tab(id)} className={`tab${tab === id ? " on" : ""}`}>
              {setLabel(id)} <em>{r ? r.misses.length : "–"}</em>
            </button>
          );
        })}
      </div>
      <div {...t.panel}>
        {!run ? (
          <p className="empty">The {setLabel(tab).toLowerCase()} has not been run yet.</p>
        ) : !run.misses.length ? (
          <p className="empty">{run.backfilled && !run.byScenario.length ? "This backfilled run did not record its misses." : "No misses in the latest run."}</p>
        ) : (
          <div className="table-wrap">
            <table className="ledger">
              <thead>
                <tr>
                  <th>{caseWord}</th>
                  <th>Scenario</th>
                  <th className="basis">What Failed</th>
                  <th className="basis">The Agent's Reasoning</th>
                </tr>
              </thead>
              <tbody>
                {run.misses.map((m) => (
                  <tr key={m.id ?? m.invoiceId}>
                    <td>{m.id ?? m.invoiceId}</td>
                    <td>{m.scenario.replace(/_/g, " ")}</td>
                    <td className="basis">{m.failed}</td>
                    <td className="basis">
                      “{m.rationale.trim()}
                      {m.rationale.length >= 219 ? "…" : ""}”
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </section>
  );
}

function Method({ agent, e }: { agent: Agent; e: EvalsResponse }) {
  const path = EVALS_PATH(agent.id);
  const notes = e.runs.flatMap((r) => r.notes.map((n) => ({ r, n })));
  return (
    <section className="sec" aria-labelledby="evals-method">
      <h2 id="evals-method">How This Is Measured</h2>
      <ul className="evals-method">
        {e.sets.map((s) => (
          <li key={s.name}>
            <strong>{setLabel(s.name)}</strong>: seed {s.seed}
            {s.cases != null ? `, ${s.cases} cases` : ""}
            {s.heldOut && s.heldOutSince ? `, held out since ${s.heldOutSince} (prompt ${s.frozenAtPrompt ?? "not recorded"})` : ""}. {s.description}
          </li>
        ))}
        <li>Each case runs to its first decision point and stops there, so nothing is approved. A full run costs about half a cent per case on the fast model.</li>
        {notes.map(({ r, n }, i) => (
          <li key={i}>
            {dateOf(r.startedAt)}, {setLabel(r.set).toLowerCase()}: {n}
          </li>
        ))}
        <li>
          Reports:{" "}
          <a href={repoLink(`${path}/RESULTS.md`)} target="_blank" rel="noreferrer">
            Tuned Set ↗
          </a>
          {latestRun(e, "heldout") && (
            <>
              {" · "}
              <a href={repoLink(`${path}/RESULTS-heldout.md`)} target="_blank" rel="noreferrer">
                Held-Out Set ↗
              </a>
            </>
          )}
          {" · "}
          <a href={`${DOCS.repo}/tree/main/${path}`} target="_blank" rel="noreferrer">
            Eval code ↗
          </a>
        </li>
      </ul>
    </section>
  );
}
