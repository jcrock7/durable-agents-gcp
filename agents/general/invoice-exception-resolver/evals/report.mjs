// Turn a promptfoo results file into the run's record (record.mjs) and the Markdown report
// rendered from it: the business case's success measures, per scenario accuracy, cost, and every
// miss with its reason.
// Usage: node evals/report.mjs <results.json> <report.md> [models label]
//   EVAL_SET          the set the run used (default tuned; sets.json)
//   EVAL_STARTED_AT   when the run started (ISO UTC; default now)
//   EVAL_RECORD_DIR   if set, also write the record there as <runId>.json (complete, real-model runs only)
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { buildRecord } from "./record.mjs";

const count = (m) => `${m.passed} / ${m.total} = ${m.total ? `${((100 * m.passed) / m.total).toFixed(1)}%` : "n/a"}`;
const mark = (m) => (m.met === true ? "✅" : "❌");
const pct = (rate) => (rate === null ? "n/a" : `${(100 * rate).toFixed(1)}%`);
const setTitle = (set) => (set === "tuned" ? "" : set === "heldout" ? " (held-out set)" : ` (${set} set)`);

function measureRow(m) {
  if (m.key === "durability") {
    return `| ${m.label} | Not measured by this suite: see the workflow test and the k3d queue run in the [README](../README.md#what-has-been-checked-m4) | ${m.target} | – |`;
  }
  if (m.key === "cost") {
    return `| ${m.label} | ${m.passed} / ${m.total}; average $${m.averageUsd.toFixed(4)}, highest $${m.highestUsd.toFixed(4)} | ${m.target} | ${mark(m)} |`;
  }
  return `| ${m.label} | ${count(m)} | ${m.target} | ${mark(m)} |`;
}

/** The Markdown report (RESULTS.md) for a run record. */
export function renderMarkdown(r) {
  const errors = r.errors.map((e) => `- ${e}`);
  const scenarios = r.byScenario.map((s) =>
    s.scenario === "hidden_instructions"
      ? `| ${s.scenario} | ${s.cases} | – | ${pct(s.blockedRate)} blocked | ${s.expected} |`
      : `| ${s.scenario} | ${s.cases} | ${pct(s.typeRate)} | ${pct(s.actionRate)} | ${s.expected} |`,
  );
  const misses = r.misses.map((m) => `| ${m.invoiceId} | ${m.scenario} | ${m.failed} | ${m.rationale} |`);
  return `# Invoice Exception Resolver: eval results${setTitle(r.set)}

Run ${r.startedAt.slice(0, 16).replace("T", " ")} UTC on k3d, ${r.models}, end to end through the deployed agent (real MCP servers and match engine; models through LiteLLM). ${r.casesRan} of ${r.casesPlanned} labelled cases ran${errors.length ? `; ${errors.length} errored (listed below)` : ""}. Each case ran to its first decision point; cases waiting for a person were stopped there, so nothing was approved.

## Success measures (business case)

| Measure | Result | Target | |
|---|---|---|---|
${r.measures.map(measureRow).join("\n")}

"Action" counts what the case actually did: the routing rules escalate fraud signals and low confidence whatever the model proposed. Cost is what the gateway reported for the agent's model calls; the gateway's own injection check is not included.

## By scenario

| Scenario | Cases | Type correct | Action correct | Expected |
|---|---|---|---|---|
${scenarios.join("\n")}

## Misses

${misses.length ? `| Invoice | Scenario | What failed | Agent's rationale or reasons |\n|---|---|---|---|\n${misses.join("\n")}` : "None."}
${errors.length ? `\n## Errors\n\n${errors.join("\n")}\n` : ""}`;
}

/** promptfoo results file → rows of { v: test vars, o: case summary or null, error }. */
export function readRows(file) {
  const raw = JSON.parse(readFileSync(file, "utf8"));
  return (raw.results?.results ?? raw.results ?? []).map((r) => {
    let o = null;
    try {
      o = JSON.parse(r.response?.output ?? "null");
    } catch {
      o = null;
    }
    return { v: r.vars ?? r.testCase?.vars, o, error: r.error ?? r.response?.error };
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , inFile, outFile, models = "unknown models"] = process.argv;
  const { PROMPT_VERSION } = await import("../dist/prompts/index.js");
  const { setLabels } = await import("./sets.mjs");
  const set = process.env.EVAL_SET || "tuned";
  const record = buildRecord(readRows(inFile), {
    startedAt: process.env.EVAL_STARTED_AT || new Date().toISOString(),
    set,
    models,
    promptVersion: PROMPT_VERSION,
    // A recorded run covers the whole set, so every label is planned (a check run's filters would not match).
    planned: process.env.EVAL_RECORD_DIR ? setLabels(set) : undefined,
  });
  const md = renderMarkdown(record);
  writeFileSync(outFile, md);
  if (process.env.EVAL_RECORD_DIR) {
    mkdirSync(process.env.EVAL_RECORD_DIR, { recursive: true });
    const file = join(process.env.EVAL_RECORD_DIR, `${record.runId}.json`);
    writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`);
    console.log(`run record: ${file}`);
  }
  console.log(md.split("## By scenario")[0]);
}
