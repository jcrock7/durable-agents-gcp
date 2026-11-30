import { useEffect, useRef, useState } from "react";
import type { AgentOverview, Outcome } from "./api.js";

/** The chart's outcomes in stacking order, bottom up, with their plain names. Colours are status colours (styles.css). */
export const OUTCOMES: Array<[Outcome, string]> = [
  ["auto", "Closed by the agent"],
  ["decided", "Closed after a decision"],
  ["waiting", "Waiting on you"],
  ["stopped", "Stopped by a rule"],
  ["open", "Still running or ended early"],
];

const H = 140;
const PAD_L = 26;
const PAD_B = 20;
const GAP = 2;

/** A round ceiling for the shared scale, so every agent's chart reads against the same gridlines. */
export function niceMax(n: number): number {
  const step = n <= 10 ? 5 : n <= 50 ? 10 : n <= 200 ? 50 : 100;
  return Math.max(step * 2, Math.ceil(n / step) * step);
}

const total = (d: Record<Outcome, number>) => OUTCOMES.reduce((s, [k]) => s + d[k], 0);
const weekday = (day: string) => new Date(`${day}T12:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", timeZone: "UTC" });

function useWidth<T extends HTMLElement>(): [React.RefObject<T | null>, number] {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(300);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(([e]) => setWidth(Math.max(200, Math.round(e!.contentRect.width))));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, width];
}

/** Runs per day for the last 7 days, stacked by outcome, on a scale shared with the other agents. Hover or focus a day for its numbers. */
export function OutcomeChart({ name, days, max }: { name: string; days: AgentOverview["days"]; max: number }) {
  const [ref, W] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const plotH = H - PAD_B;
  const y = (v: number) => plotH - (v / max) * (plotH - 6);
  const slot = (W - PAD_L) / days.length;
  const bw = Math.min(26, slot * 0.56);
  const shown = hover == null ? null : days[hover];

  return (
    <div className="ochart" ref={ref}>
      <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`${name}: runs per day for the last 7 days, by outcome. The table after the chart lists the numbers.`}>
        {[0, max / 2, max].map((g) => (
          <g key={g}>
            <line x1={PAD_L} x2={W} y1={y(g)} y2={y(g)} className={g === 0 ? "base" : "grid"} />
            <text x={PAD_L - 6} y={y(g) + 4} textAnchor="end" className="axis">
              {g}
            </text>
          </g>
        ))}
        {days.map((d, i) => {
          const x = PAD_L + i * slot + (slot - bw) / 2;
          let top = plotH;
          return (
            <g key={d.day} className={hover != null && hover !== i ? "col dim" : "col"}>
              {OUTCOMES.map(([k]) => {
                const v = d[k];
                if (!v) return null;
                const h = Math.max(2, (v / max) * (plotH - 6));
                const first = top === plotH;
                top -= h;
                // A 2px gap of the sheet's colour between stacked segments.
                return <rect key={k} x={x} y={top} width={bw} height={Math.max(1, h - (first ? 0 : GAP))} className={`o-${k}`} />;
              })}
              <text x={x + bw / 2} y={H - 4} textAnchor="middle" className={i === days.length - 1 ? "axis today" : "axis"}>
                {i === days.length - 1 ? "Today" : weekday(d.day)}
              </text>
              <rect
                x={PAD_L + i * slot}
                y={0}
                width={slot}
                height={plotH}
                className="hit"
                tabIndex={0}
                aria-label={`${i === days.length - 1 ? "Today" : weekday(d.day)}: ${total(d)} runs`}
                onMouseEnter={() => setHover(i)}
                onMouseLeave={() => setHover(null)}
                onFocus={() => setHover(i)}
                onBlur={() => setHover(null)}
              />
            </g>
          );
        })}
      </svg>
      {shown && hover != null && (
        <div className="otip" role="tooltip" style={{ left: Math.min(W - 200, Math.max(0, PAD_L + hover * slot + slot / 2 - 100)) }}>
          <b>
            {name} · {hover === days.length - 1 ? "Today" : weekday(shown.day)}
          </b>
          {OUTCOMES.map(([k, label]) => (
            <div key={k}>
              <i className={`o-${k}`} />
              {label}
              <em>{shown[k]}</em>
            </div>
          ))}
          <div className="otip-sum">
            All runs<em>{total(shown)}</em>
          </div>
        </div>
      )}
      <table className="sr">
        <caption>{name}, runs per day</caption>
        <thead>
          <tr>
            <th>Day</th>
            {OUTCOMES.map(([k, label]) => (
              <th key={k}>{label}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {days.map((d) => (
            <tr key={d.day}>
              <td>{d.day}</td>
              {OUTCOMES.map(([k]) => (
                <td key={k}>{d[k]}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** The key for every agent's chart, shown once above them. */
export function OutcomeKey() {
  return (
    <div className="okey" aria-label="Chart key">
      {OUTCOMES.map(([k, label]) => (
        <span key={k}>
          <i className={`o-${k}`} />
          {label}
        </span>
      ))}
    </div>
  );
}
