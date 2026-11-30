import { Fragment, useEffect, useRef, useState } from "react";
import type { Agent, Mission } from "./api.js";
import { Chevrons, Flag, Gauge, List, Logo, Radar } from "./icons.js";

export type View = "overview" | "needs" | "cases" | "evals" | "agent";

const monogram = (name: string) =>
  name
    .split(/\s+/)
    .map((w) => w[0])
    .join("")
    .slice(0, 2)
    .toUpperCase();

/** Primary navigation: overview, the decision queue, all cases, then the agents. Every item is a link, so it opens in a new tab too. */
export function Sidebar(props: {
  agents: Agent[];
  view: View;
  selected: string;
  collapsed: boolean;
  needPerson: number;
  platform?: Mission["platform"];
  servers?: Mission["servers"];
  onToggle: () => void;
}) {
  const { agents, view, selected, collapsed } = props;
  const [roadmap, setRoadmap] = useState(false);
  const [healthOpen, setHealthOpen] = useState(false);
  const healthRef = useRef<HTMLDivElement>(null);
  const healthBtn = useRef<HTMLButtonElement>(null);
  const live = agents.filter((a) => a.built);
  const planned = agents.filter((a) => !a.built);
  const down = (props.platform ?? []).filter((p) => p.ok === false);

  useEffect(() => {
    if (!healthOpen) return;
    // Escape or a click outside closes the panel; Escape returns focus to the button.
    const close = (e: Event) => {
      if (e instanceof KeyboardEvent) {
        if (e.key !== "Escape") return;
        setHealthOpen(false);
        healthBtn.current?.focus();
      } else if (!healthRef.current?.contains(e.target as Node)) setHealthOpen(false);
    };
    addEventListener("mousedown", close);
    addEventListener("keydown", close);
    return () => {
      removeEventListener("mousedown", close);
      removeEventListener("keydown", close);
    };
  }, [healthOpen]);
  const text = collapsed ? "" : "hide-narrow";
  // The phone layout shows the rail as a strip; these short names sit under its icons there.
  const short = (label: string) => (
    <span className="phone-label" aria-hidden="true">
      {label}
    </span>
  );

  const agentRow = (a: Agent) => (
    <a
      key={a.id}
      href={`#/agent/${a.id}`}
      className={`nav-item${view === "agent" && a.id === selected ? " current" : ""}${a.built ? "" : " soon"}`}
      aria-current={view === "agent" && a.id === selected ? "page" : undefined}
      aria-label={`${a.name}, ${a.built ? a.purpose : "on the roadmap"}${a.needsPerson ? `, ${a.needsPerson} ${a.needsPerson === 1 ? "decision" : "decisions"} waiting` : ""}`}
      title={`${a.name} · ${a.built ? a.purpose : "On the roadmap"}`}
    >
      <span className="monogram" aria-hidden="true">
        {monogram(a.name)}
        <span className={`dot s-${a.status}`} />
      </span>
      {!collapsed && <span className={`grow ${text}`}>{a.name}</span>}
      {short(a.name.split(/\s+/)[0]!)}
      {a.needsPerson > 0 && (
        <span className="nav-count" aria-hidden="true">
          {a.needsPerson}
        </span>
      )}
    </a>
  );

  return (
    <nav aria-label="Primary" className={`sidebar${collapsed ? " collapsed" : ""}`}>
      <div className="side-top">
        {!collapsed && (
          <div className={`brand ${text}`}>
            <Logo />
            Agent Operations
          </div>
        )}
        <button type="button" className="icon-btn" onClick={props.onToggle} aria-label={collapsed ? "Expand navigation" : "Collapse navigation"} title={collapsed ? "Expand navigation" : "Collapse navigation"}>
          <Chevrons flip={collapsed} />
        </button>
      </div>

      <a href="#/overview" className={`nav-item${view === "overview" ? " current" : ""}`} aria-current={view === "overview" ? "page" : undefined} title="Overview">
        <Radar size={18} />
        {!collapsed && <span className={`grow ${text}`}>Overview</span>}
        {short("Overview")}
      </a>
      <a href="#/cases/needs" className={`nav-item${view === "needs" ? " current" : ""}`} aria-current={view === "needs" ? "page" : undefined} title="Needs Decision" aria-label={`Needs Decision${props.needPerson ? `, ${props.needPerson} waiting` : ""}`}>
        <Flag />
        {!collapsed && <span className={`grow ${text}`}>Needs Decision</span>}
        {short("Decide")}
        {props.needPerson > 0 && (
          <span className="nav-count" aria-hidden="true">
            {props.needPerson}
          </span>
        )}
      </a>
      <a href="#/cases" className={`nav-item${view === "cases" ? " current" : ""}`} aria-current={view === "cases" ? "page" : undefined} title="All Cases">
        <List />
        {!collapsed && <span className={`grow ${text}`}>All Cases</span>}
        {short("Cases")}
      </a>
      <a href="#/evals" className={`nav-item${view === "evals" ? " current" : ""}`} aria-current={view === "evals" ? "page" : undefined} title="Evals">
        <Gauge />
        {!collapsed && <span className={`grow ${text}`}>Evals</span>}
        {short("Evals")}
      </a>

      {!collapsed && <div className={`side-label ${text}`}>Agents</div>}
      {live.map(agentRow)}

      {planned.length > 0 && !collapsed && (
        <button type="button" className={`side-label ${text}`} aria-expanded={roadmap} onClick={() => setRoadmap(!roadmap)}>
          <span>Roadmap</span>
          <span>
            {planned.length} {roadmap ? "–" : "+"}
          </span>
        </button>
      )}
      {(roadmap || planned.some((a) => view === "agent" && a.id === selected)) && planned.map(agentRow)}

      <div className="side-foot-wrap" ref={healthRef}>
        <button
          ref={healthBtn}
          type="button"
          className="side-foot"
          title={collapsed ? "System Health" : undefined}
          aria-expanded={healthOpen}
          aria-controls="health-pop"
          aria-label={`System Health${!props.platform ? "" : down.length ? `, ${down.length} down` : ", all healthy"}`}
          onClick={() => setHealthOpen(!healthOpen)}
        >
          <span className={`health-dot ${!props.platform ? "unknown" : down.length ? "down" : "ok"}`} aria-hidden="true" />
          {!collapsed && <span className={text}>System Health{down.length ? ` · ${down.length} down` : ""}</span>}
          {short("Health")}
        </button>
        {healthOpen && (
          // Opens beside the rail, over the page: the page itself never moves or scrolls.
          <div className="health-pop" id="health-pop" role="group" aria-label="System health">
            <b className="health-pop-title">System Health</b>
            <span className="muted">The services the agents run on, checked every few seconds.</span>
            {!props.platform ? (
              <p className="muted">Not reported yet.</p>
            ) : (
              <dl className="kv">
                {props.platform.map((p) => (
                  <Fragment key={p.name}>
                    <dt>{p.name}</dt>
                    <dd className={p.ok === false ? "down" : undefined}>{p.ok === null ? "Unknown" : p.ok ? "Healthy" : "Down"}</dd>
                  </Fragment>
                ))}
                {(props.servers ?? []).map((s) => (
                  <Fragment key={s.name}>
                    <dt>{s.name}</dt>
                    <dd className={s.ready === 0 ? "down" : undefined}>
                      {s.ready} of {s.replicas} ready
                    </dd>
                  </Fragment>
                ))}
              </dl>
            )}
          </div>
        )}
      </div>
    </nav>
  );
}
