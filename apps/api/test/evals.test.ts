import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp } from "../dist/app.js";
import { evalsResponse, headline, loadEvals, type RunRecord } from "../dist/evals.js";
import type { KubernetesSource, LiteLLMSource, TemporalSource } from "../dist/sources.js";

const AGENT = "invoice-exception-resolver";
const SETS = {
  tuned: { seed: 20931, heldOut: false, heldOutSince: null, frozenAtPrompt: null, exclude: [], description: "tuned" },
  heldout: { seed: 41207, heldOut: true, heldOutSince: "2026-11-29", frozenAtPrompt: "2026-11-21.2", exclude: ["INV-20931"], description: "held out" },
};

function run(over: Partial<RunRecord> & { action?: [number, number] }): RunRecord {
  const { action = [92, 94], ...rest } = over;
  const set = rest.set ?? "tuned";
  return {
    schema: 1,
    runId: `${(rest.startedAt ?? "2026-11-20T00:21:00Z").slice(0, 16).replace(/[-:]/g, "")}Z-${set}`,
    agentId: AGENT,
    startedAt: "2026-11-20T00:21:00Z",
    set,
    seed: set === "heldout" ? 41207 : 20931,
    heldOut: set === "heldout",
    heldOutSince: set === "heldout" ? "2026-11-29" : null,
    models: "flash-lite / flash-lite",
    promptVersion: "2026-11-21.2",
    casesHash: "0123456789abcdef",
    casesPlanned: 96,
    casesRan: 96,
    errors: [],
    totalCostUsd: 0.49,
    measures: [
      { key: "action", label: "Action matches the labelled action", target: "85% or more", passed: action[0], total: action[1], rate: action[0] / action[1], met: action[0] / action[1] >= 0.85 },
      { key: "durability", label: "Runs surviving a worker restart without repeating steps", target: "100%", passed: null, total: null, rate: null, met: null, note: "Not measured by this suite" },
    ],
    byScenario: [],
    misses: [],
    backfilled: false,
    source: null,
    notes: [],
    ...rest,
  };
}

function evalsDir(runs: RunRecord[], extra: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "evals-"));
  mkdirSync(join(dir, AGENT, "runs"), { recursive: true });
  writeFileSync(join(dir, AGENT, "sets.json"), JSON.stringify(SETS));
  for (const r of runs) writeFileSync(join(dir, AGENT, "runs", `${r.runId}.json`), JSON.stringify(r));
  for (const [name, body] of Object.entries(extra)) writeFileSync(join(dir, AGENT, "runs", name), body);
  return dir;
}

describe("loadEvals", () => {
  it("returns nothing for a missing folder", () => {
    expect(loadEvals(join(tmpdir(), "no-such-evals-dir"), AGENT)).toEqual({ sets: {}, runs: [] });
  });

  it("skips files that are not valid records, and logs each", () => {
    const log = vi.fn();
    const dir = evalsDir([run({}), run({ startedAt: "2026-11-29T10:05:00Z", set: "heldout" })], { "broken.json": "{", "other.json": JSON.stringify({ hello: 1 }) });
    const loaded = loadEvals(dir, AGENT, log);
    expect(loaded.runs).toHaveLength(2);
    expect(log).toHaveBeenCalledTimes(2);
    expect(log.mock.calls.every(([m]) => String(m).startsWith("skipped eval record"))).toBe(true);
    expect(Object.keys(loaded.sets)).toEqual(["tuned", "heldout"]);
  });

  it("sorts newest first, with a date-only backfill before that day's timed run", () => {
    const dir = evalsDir([run({ startedAt: "2026-11-20", runId: "20261120-tuned-first" }), run({}), run({ startedAt: "2026-11-29T10:05:00Z" })]);
    expect(loadEvals(dir, AGENT).runs.map((r) => r.startedAt)).toEqual(["2026-11-29T10:05:00Z", "2026-11-20T00:21:00Z", "2026-11-20"]);
  });
});

describe("headline", () => {
  it("uses the tuned run until a held-out run exists", () => {
    expect(headline([run({})])).toMatchObject({ rate: "97.9%", passed: 92, total: 94, set: "tuned" });
  });

  it("prefers the latest held-out run", () => {
    expect(headline([run({ startedAt: "2026-11-29T10:05:00Z", set: "heldout", action: [87, 93] }), run({})])).toMatchObject({ rate: "93.5%", set: "heldout" });
  });

  it("says how many cases ran, so a partial run is never a silent headline", () => {
    expect(headline([run({ set: "heldout", action: [19, 19], casesPlanned: 95, casesRan: 20 })])).toMatchObject({ rate: "100.0%", casesRan: 20, casesPlanned: 95 });
  });

  it("is undefined with no runs", () => {
    expect(headline([])).toBeUndefined();
  });
});

describe("evalsResponse", () => {
  const sets = SETS as never;
  it("compares tuned and held-out only on the same models", () => {
    const h = run({ startedAt: "2026-11-29T10:05:00Z", set: "heldout" });
    expect(evalsResponse(AGENT, { sets, runs: [h, run({})] }).comparable).toBe(true);
    expect(evalsResponse(AGENT, { sets, runs: [{ ...h, models: "pro / pro" }, run({})] }).comparable).toBe(false);
    expect(evalsResponse(AGENT, { sets, runs: [run({})] }).comparable).toBe(false);
  });

  it("names the latest run of each set, and null for a set never run", () => {
    const e = evalsResponse(AGENT, { sets, runs: [run({})] });
    expect(e.latest).toEqual({ tuned: "20261120T0021Z-tuned", heldout: null });
    expect(e.sets.find((s) => s.name === "heldout")).toMatchObject({ seed: 41207, cases: null });
    expect(e.sets.find((s) => s.name === "tuned")).toMatchObject({ cases: 96 });
  });
});

describe("evals endpoints", () => {
  const temporal = {
    listRuns: vi.fn(async () => []),
    count: vi.fn(async () => 0),
    query: vi.fn(async () => undefined as never),
    healthy: vi.fn(async () => true),
  } as unknown as TemporalSource;
  const litellm: LiteLLMSource = { keys: vi.fn(async () => []), healthy: vi.fn(async () => true), models: vi.fn(async () => ({})) };
  const kubernetes: KubernetesSource = { deployments: vi.fn(async () => []), postgresReady: vi.fn(async () => true) };
  const app = buildApp({ temporal, litellm, kubernetes, evalsDir: evalsDir([run({})]) });
  beforeAll(async () => app.ready());
  afterAll(async () => app.close());

  it("serves an agent's runs", async () => {
    const res = await app.inject({ method: "GET", url: `/api/agents/${AGENT}/evals` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ agentId: AGENT, latest: { tuned: "20261120T0021Z-tuned", heldout: null }, comparable: false });
  });

  it("404s for an unknown agent", async () => {
    const res = await app.inject({ method: "GET", url: "/api/agents/nope/evals" });
    expect(res.statusCode).toBe(404);
  });

  it("derives each agent's headline pass rate", async () => {
    const agents = (await app.inject({ method: "GET", url: "/api/agents" })).json() as Array<{ id: string; evals?: { rate: string; set: string } }>;
    expect(agents.find((a) => a.id === AGENT)?.evals).toMatchObject({ rate: "97.9%", set: "tuned" });
    expect(agents.find((a) => a.id === "research-summarize")?.evals).toBeUndefined();
  });
});

describe("another agent's run records", () => {
  const FINOPS = "finops-cost-sentinel";
  // The layout agents/technology/finops-cost-sentinel/evals/record.mjs writes: its own measures, per-scenario pass rates, misses by id.
  const finops = (over: Partial<RunRecord> = {}): RunRecord =>
    ({
      ...run({}),
      runId: "20261130T0900Z-tuned",
      agentId: FINOPS,
      startedAt: "2026-11-30T09:00:00Z",
      seed: 1117,
      measures: [
        { key: "cause", label: "Cause category matches the label", target: "85% or more", passed: 11, total: 12, rate: 11 / 12, met: true },
        { key: "driver", label: "Top driver identified correctly", target: "90% or more", passed: 10, total: 12, rate: 10 / 12, met: false },
        { key: "cost", label: "Cost per question, under $0.05", target: "100% under", passed: 15, total: 15, rate: 1, met: true, averageUsd: 0.008, highestUsd: 0.02, limitUsd: 0.05 },
      ],
      byScenario: [{ scenario: "idle_gpu", cases: 2, passedRate: 0.5, expected: "CE-A2-HIGHGPU-4G · idle" }],
      misses: [{ id: "Q04", scenario: "commitment_expiry", failed: "driver: top driver was Compute Engine", rationale: "Compute Engine rose." }],
      ...over,
    }) as RunRecord;

  function dirWith(agentId: string, records: unknown[]): string {
    const dir = mkdtempSync(join(tmpdir(), "evals-"));
    mkdirSync(join(dir, agentId, "runs"), { recursive: true });
    records.forEach((r, i) => writeFileSync(join(dir, agentId, "runs", `${i}.json`), JSON.stringify(r)));
    return dir;
  }

  it("validate with the agent's own measure names, scenario rates and misses keyed by id", () => {
    const log = vi.fn();
    const loaded = loadEvals(dirWith(FINOPS, [finops()]), FINOPS, log);
    expect(log).not.toHaveBeenCalled();
    expect(loaded.runs[0]!.misses).toEqual([expect.objectContaining({ id: "Q04" })]);
    expect(loaded.runs[0]!.byScenario[0]).toMatchObject({ scenario: "idle_gpu", passedRate: 0.5 });
  });

  it("still read invoice misses keyed by invoiceId, and refuse a miss with no id", () => {
    const log = vi.fn();
    const inv = run({ misses: [{ invoiceId: "INV-20944", scenario: "missing_receipt", failed: "action", rationale: "x" }] as never });
    const loaded = loadEvals(dirWith(AGENT, [inv, run({ runId: "bad", misses: [{ scenario: "s", failed: "f", rationale: "r" }] as never })]), AGENT, log);
    expect(loaded.runs).toHaveLength(1);
    expect(loaded.runs[0]!.misses[0]).toMatchObject({ id: "INV-20944", invoiceId: "INV-20944" });
    expect(log).toHaveBeenCalledTimes(1);
  });

  it("take the headline from the agent's own measure, else the first", () => {
    expect(headline([finops()])).toMatchObject({ rate: "83.3%", passed: 10, total: 12, set: "tuned" });
    const other = { ...finops(), agentId: "audit-evidence-collector" } as RunRecord;
    expect(headline([other])).toMatchObject({ rate: "91.7%", passed: 11, total: 12 });
    expect(headline([finops({ measures: finops().measures.filter((m) => m.key !== "driver") })])).toBeUndefined();
  });
});
