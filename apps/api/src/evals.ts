// Eval runs for the portal's Evals page: the sets (agents/<industry>/<agent>/evals/sets.json) and
// one record per complete eval run (evals/runs/*.json, written by the agent's report.mjs), read
// from <evalsDir>/<agentId>/. A file that is not a valid record is skipped, never fatal. The record
// layout (schema 1) is shared by every agent; each agent names its own measures and scenarios.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

const rate = z.number().min(0).max(1).nullable();

export const MeasureSchema = z.object({
  /** The agent's own measure name: "action" and "type" for the invoice agent, "driver" and "cause" for the cost agent. */
  key: z.string().min(1),
  label: z.string(),
  target: z.string(),
  passed: z.number().int().nullable(),
  total: z.number().int().nullable(),
  rate,
  met: z.boolean().nullable(),
  note: z.string().optional(),
  averageUsd: z.number().optional(),
  highestUsd: z.number().optional(),
  limitUsd: z.number().optional(),
});

export const RunRecordSchema = z.object({
  schema: z.literal(1),
  runId: z.string().min(1),
  agentId: z.string().min(1),
  /** ISO UTC, or a bare date (YYYY-MM-DD) for a run backfilled without its time. */
  startedAt: z.string().regex(/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?Z)?$/),
  set: z.string().min(1),
  seed: z.number().int(),
  heldOut: z.boolean(),
  heldOutSince: z.string().nullable(),
  models: z.string(),
  promptVersion: z.string().nullable(),
  casesHash: z.string().nullable(),
  casesPlanned: z.number().int(),
  casesRan: z.number().int().nullable(),
  errors: z.array(z.string()),
  totalCostUsd: z.number().nullable(),
  measures: z.array(MeasureSchema),
  byScenario: z.array(
    z.object({
      scenario: z.string(),
      cases: z.number().int(),
      /** The invoice agent's rates per scenario. */
      typeRate: rate.optional(),
      actionRate: rate.optional(),
      blockedRate: rate.optional(),
      /** Cases in the scenario that passed every check, for agents that record that instead. */
      passedRate: rate.optional(),
      expected: z.string(),
    }),
  ),
  /** One per case that failed a check. `id` names the case; invoice records written before it name it `invoiceId`. */
  misses: z.array(
    z
      .object({ id: z.string().min(1).optional(), invoiceId: z.string().min(1).optional(), scenario: z.string(), failed: z.string(), rationale: z.string() })
      .refine((m) => m.id !== undefined || m.invoiceId !== undefined, { message: "a miss needs an id" })
      .transform((m) => ({ ...m, id: (m.id ?? m.invoiceId)! })),
  ),
  backfilled: z.boolean(),
  source: z.string().nullable(),
  notes: z.array(z.string()),
});
export type RunRecord = z.infer<typeof RunRecordSchema>;
export type Measure = z.infer<typeof MeasureSchema>;

export const SetDefSchema = z.object({
  seed: z.number().int(),
  heldOut: z.boolean(),
  heldOutSince: z.string().nullable(),
  frozenAtPrompt: z.string().nullable(),
  exclude: z.array(z.string()),
  description: z.string(),
});
export const SetsSchema = z.record(z.string(), SetDefSchema);
export type SetDef = z.infer<typeof SetDefSchema>;

export interface LoadedEvals {
  sets: Record<string, SetDef>;
  runs: RunRecord[];
}

export interface EvalsResponse {
  agentId: string;
  sets: Array<{ name: string; cases: number | null } & SetDef>;
  /** Newest first. */
  runs: RunRecord[];
  /** Set name → runId of its latest run, or null. */
  latest: Record<string, string | null>;
  /** The latest tuned and held-out runs exist and used the same models. */
  comparable: boolean;
}

export interface EvalHeadline {
  rate: string;
  passed: number;
  total: number;
  set: string;
  runId: string;
  startedAt: string;
  /** How many of the run's planned cases ran (null when not recorded), so a partial run is shown as one. */
  casesRan: number | null;
  casesPlanned: number;
}

/** Sets and runs for one agent; missing folders give nothing, bad files are skipped and logged. */
export function loadEvals(dir: string, agentId: string, log: (msg: string) => void = () => {}): LoadedEvals {
  const root = join(dir, agentId);
  let sets: Record<string, SetDef> = {};
  const setsFile = join(root, "sets.json");
  if (existsSync(setsFile)) {
    try {
      sets = SetsSchema.parse(JSON.parse(readFileSync(setsFile, "utf8")));
    } catch (err) {
      log(`skipped eval sets ${setsFile}: ${(err as Error).message}`);
    }
  }
  const runsDir = join(root, "runs");
  const runs: RunRecord[] = [];
  if (existsSync(runsDir)) {
    for (const name of readdirSync(runsDir).filter((f) => f.endsWith(".json"))) {
      try {
        runs.push(RunRecordSchema.parse(JSON.parse(readFileSync(join(runsDir, name), "utf8"))));
      } catch (err) {
        log(`skipped eval record ${name}: ${(err as Error).message.split("\n")[0]}`);
      }
    }
  }
  // ISO strings sort by time; a bare date sorts before any time on that day.
  runs.sort((a, b) => (a.startedAt < b.startedAt ? 1 : a.startedAt > b.startedAt ? -1 : 0));
  return { sets, runs };
}

const latestOf = (runs: RunRecord[], set: string) => runs.find((r) => r.set === set);

export function evalsResponse(agentId: string, { sets, runs }: LoadedEvals): EvalsResponse {
  const names = [...new Set([...Object.keys(sets), ...runs.map((r) => r.set)])];
  const tuned = latestOf(runs, "tuned");
  const heldout = latestOf(runs, "heldout");
  return {
    agentId,
    sets: Object.entries(sets).map(([name, def]) => ({ name, ...def, cases: latestOf(runs, name)?.casesPlanned ?? null })),
    runs,
    latest: Object.fromEntries(names.map((n) => [n, latestOf(runs, n)?.runId ?? null])),
    comparable: Boolean(tuned && heldout && tuned.models === heldout.models),
  };
}

/** The measure each agent's headline pass rate comes from. An agent not listed: its run's first measure. */
export const HEADLINE_MEASURE: Record<string, string> = {
  "invoice-exception-resolver": "action",
  "finops-cost-sentinel": "driver",
};

/** The measure a run's headline rate comes from (HEADLINE_MEASURE, else the first). */
export const headlineMeasure = (run: RunRecord): Measure | undefined => {
  const key = HEADLINE_MEASURE[run.agentId] ?? run.measures[0]?.key;
  return run.measures.find((m) => m.key === key);
};

/** The pass rate the agent page and Overview show: latest held-out run, else latest tuned run. */
export function headline(runs: RunRecord[]): EvalHeadline | undefined {
  const scoredMeasure = (r: RunRecord) => {
    const m = headlineMeasure(r);
    return m && m.rate !== null && m.passed !== null && m.total !== null ? m : undefined;
  };
  const scored = (set: string) => runs.find((r) => r.set === set && scoredMeasure(r));
  const run = scored("heldout") ?? scored("tuned");
  const m = run ? scoredMeasure(run) : undefined;
  if (!run || !m || m.rate === null) return undefined;
  return { rate: `${(100 * m.rate).toFixed(1)}%`, passed: m.passed!, total: m.total!, set: run.set, runId: run.runId, startedAt: run.startedAt, casesRan: run.casesRan, casesPlanned: run.casesPlanned };
}
