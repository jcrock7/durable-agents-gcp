// Turn a promptfoo results file into the run's record (record.mjs) and the Markdown report
// rendered from it: the business case's success measures, per scenario results, cost, and every
// miss with its reason.
// Usage: node evals/report.mjs <results.json> <report.md> [models label]
//   EVAL_SET          the set the run used (default tuned; sets.json)
//   EVAL_STARTED_AT   when the run started (ISO UTC; default now)
//   EVAL_RECORD_DIR   if set, also write the record there as <runId>.json (complete, real-model runs only)
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { buildRecord } from "./record.mjs";
import { currentSet, setLabels } from "./sets.mjs";

const count = (m) => `${m.passed} / ${m.total} = ${m.total ? `${((100 * m.passed) / m.total).toFixed(1)}%` : "n/a"}`;
const mark = (m) => (m.met === true ? "✅" : m.met === false ? "❌" : "–");
const pct = (rate) => (rate === null ? "n/a" : `${(100 * rate).toFixed(1)}%`);
const setTitle = (set) => (set === "tuned" ? "" : set === "heldout" ? " (held-out set)" : ` (${set} set)`);

function measureRow(m) {
  if (m.key === "cost") return `| ${m.label} | ${m.passed} / ${m.total}; average $${m.averageUsd.toFixed(4)}, highest $${m.highestUsd.toFixed(4)} | ${m.target} | ${mark(m)} |`;
  return `| ${m.label} | ${count(m)} | ${m.target} | ${mark(m)} |`;
}

/** The Markdown report (RESULTS.md) for a run record. */
export function renderMarkdown(r) {
  const errors = r.errors.map((e) => `- ${e}`);
  const scenarios = r.byScenario.map((s) => `| ${s.scenario} | ${s.cases} | ${pct(s.passedRate)} | ${s.expected} |`);
  const misses = r.misses.map((m) => `| ${m.id} | ${m.scenario} | ${m.failed} | ${m.rationale} |`);
  return `# FinOps Cost Sentinel: eval results${setTitle(r.set)}

Run ${r.startedAt.slice(0, 16).replace("T", " ")} UTC on k3d, ${r.models}, end to end through the deployed agent (real MCP servers and SQL on the synthetic bill, seed ${r.seed}; models through LiteLLM). ${r.casesRan} of ${r.casesPlanned} labelled questions ran${errors.length ? `; ${errors.length} errored (listed below)` : ""}. Each case ran until its answer was out; cases waiting for a decision on recommendations were stopped there, so nothing was approved.

## Success measures (business case)

| Measure | Result | Target | |
|---|---|---|---|
${r.measures.map(measureRow).join("\n")}

A driver counts when the answer's first driver names the planted cause in any governed breakdown (evals/score.mjs lists the accepted keys). Cost is what the gateway reported for the agent's model calls.

## By scenario

| Scenario | Questions | All checks passed | Expected |
|---|---|---|---|
${scenarios.join("\n")}

## Misses

${misses.length ? `| Question | Scenario | What failed | Answer or reasons |\n|---|---|---|---|\n${misses.join("\n")}` : "None."}
${errors.length ? `\n## Errors\n\n${errors.join("\n")}\n` : ""}`;
}

/** promptfoo's results file → rows of { v, o } (o null when the provider errored). */
export function rowsOf(results) {
  return (results.results?.results ?? results.results ?? []).map((t) => {
    const v = t.vars ?? t.testCase?.vars ?? {};
    let o = null;
    try {
      o = t.response?.output ? JSON.parse(t.response.output) : null;
    } catch {
      o = null;
    }
    return { v, o, ...(o ? {} : { error: t.error ?? t.response?.error ?? "no output" }) };
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [resultsPath, reportPath, models = "unknown models"] = process.argv.slice(2);
  if (!resultsPath || !reportPath) {
    console.error("usage: node evals/report.mjs <results.json> <report.md> [models label]");
    process.exit(2);
  }
  const set = currentSet();
  // A recorded run covers the whole set, so every label is planned (a check run's filters would not match).
  const planned = process.env.EVAL_RECORD_DIR
    ? setLabels(set.name).map((l) => ({ id: l.id, scenario: l.scenario, kind: l.kind, question: l.question, expected: JSON.stringify(l.expected) }))
    : undefined;
  const { PROMPT_VERSION } = await import("../dist/prompts/index.js");
  const record = buildRecord(rowsOf(JSON.parse(readFileSync(resultsPath, "utf8"))), {
    startedAt: process.env.EVAL_STARTED_AT ?? new Date().toISOString(),
    set: set.name,
    models,
    promptVersion: PROMPT_VERSION,
    planned,
  });
  writeFileSync(reportPath, renderMarkdown(record));
  console.log(`report written to ${reportPath}`);
  for (const m of record.measures) console.log(`  ${mark(m)} ${m.label}: ${m.key === "cost" ? `${m.passed}/${m.total}` : count(m)}`);
  if (process.env.EVAL_RECORD_DIR) {
    mkdirSync(process.env.EVAL_RECORD_DIR, { recursive: true });
    writeFileSync(join(process.env.EVAL_RECORD_DIR, `${record.runId}.json`), `${JSON.stringify(record, null, 2)}\n`);
    console.log(`record written to ${process.env.EVAL_RECORD_DIR}/${record.runId}.json`);
  }
}
