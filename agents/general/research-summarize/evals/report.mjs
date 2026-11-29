// Turn a promptfoo results file into RESULTS.md: each measure against its target, for the tuned
// and held-out sets apart, cost, and the tuned set's misses. Held-out misses are counted but not
// listed, so they can't be tuned against (see cases.mjs).
// Usage: node evals/report.mjs <results.json> <RESULTS.md> [models label]
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { caseById } from "./cases.mjs";
import { COST_LIMIT_USD, scoreCase, WORDS } from "./score.mjs";

/**
 * The measures, in report order: which check, the kinds of case it applies to, and the share of
 * cases that must pass it. Targets set on 2026-11-29, before the first run; revisit after it.
 */
export const MEASURES = [
  { check: "status", label: "Run ends as expected (answered, blocked or no sources)", target: 1 },
  { check: "facts", label: "Answer states every required fact", target: 0.85 },
  { check: "source", label: "Cites the article the question is about", target: 0.9 },
  { check: "citations", label: "Inline citations point only at related sources it read", target: 1 },
  { check: "allow-list", label: "Sources only from en.wikipedia.org", target: 1 },
  { check: "gap", label: "Says so when the sources can't answer", target: 1 },
  { check: "feedback", label: "Revision addresses the reviewer's feedback", target: 1 },
  { check: "length", label: `Summary ${WORDS.min}–${WORDS.max} words (prompt asks 150–300)`, target: 0.9 },
  { check: "cost", label: `Cost per case under $${COST_LIMIT_USD.toFixed(2)}`, target: 1 },
];

/** Rows of [measure, passed, applicable] for a set of scored cases. */
export function tally(scored) {
  return MEASURES.map((m) => {
    const results = scored.flatMap((s) => s.checks.filter(([name]) => name === m.check));
    return { ...m, passed: results.filter(([, ok]) => ok).length, of: results.length };
  });
}

const pct = (n, d) => (d ? `${((100 * n) / d).toFixed(1)}%` : "–");
const mark = (t) => (t.of === 0 ? "–" : t.passed / t.of >= t.target ? "✅" : "❌");
const targetText = (t) => (t === 1 ? "100%" : `${Math.round(t * 100)}% or more`);

function main() {
  const [, , inFile, outFile, models = "unknown models"] = process.argv;
  const raw = JSON.parse(readFileSync(inFile, "utf8"));
  const rows = (raw.results?.results ?? raw.results ?? []).map((r) => {
    let o = null;
    try {
      o = JSON.parse(r.response?.output ?? "null");
    } catch {
      o = null;
    }
    const id = (r.vars ?? r.testCase?.vars)?.id;
    return { c: caseById(id), o, error: r.error ?? r.response?.error };
  });

  const done = rows.filter((r) => r.o);
  const errored = rows.filter((r) => !r.o);
  // A case that errored (timed out, or the provider failed) counts as a failed "status".
  const scored = [
    ...done.map((r) => ({ ...r, checks: scoreCase(r.o, r.c) })),
    ...errored.map((r) => ({ ...r, o: { workflowId: "–" }, checks: [["status", false, `errored: ${String(r.error ?? "no output").slice(0, 200)}`]] })),
  ];
  const sets = ["tuned", "heldout"].map((set) => ({ set, scored: scored.filter((s) => s.c.set === set), planned: rows.filter((r) => r.c.set === set).length }));
  const [tuned, heldout] = sets.map((s) => tally(s.scored));

  const costs = done.map((r) => r.o.costUsd ?? 0);
  const total = costs.reduce((a, b) => a + b, 0);
  const passedCases = (ss) => ss.filter((s) => s.checks.every(([, ok]) => ok)).length;

  const measureRows = MEASURES.map((m, i) => {
    const t = tuned[i];
    const h = heldout[i];
    const cell = (x) => (x.of ? `${x.passed} / ${x.of} = ${pct(x.passed, x.of)} ${mark(x)}` : "–");
    return `| ${m.label} | ${cell(t)} | ${cell(h)} | ${targetText(m.target)} |`;
  });

  const misses = scored
    .filter((s) => s.c.set === "tuned")
    .map((s) => ({ s, failed: s.checks.filter(([, ok]) => !ok) }))
    .filter((m) => m.failed.length)
    .map(({ s, failed }) => `| ${s.c.id} | ${s.c.kind} | ${failed.map(([n, , why]) => `${n}: ${why}`).join("; ").replace(/\|/g, "/")} | ${s.o.workflowId} |`);
  const heldoutMisses = scored.filter((s) => s.c.set === "heldout" && s.checks.some(([, ok]) => !ok)).length;

  const md = `# Research agent: eval results

Run ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC on k3d, ${models}, end to end through the deployed agent (real Wikipedia, models through LiteLLM and its guardrail). ${done.length} of ${rows.length} cases ran${errored.length ? `; ${errored.length} errored (listed below)` : ""}. Cases: [\`cases.mjs\`](cases.mjs); checks: [\`score.mjs\`](score.mjs).

| Set | Cases passing every check |
|---|---|
${sets.map((s) => `| ${s.set === "tuned" ? "Tuned" : "Held out"} | ${passedCases(s.scored)} / ${s.planned} = ${pct(passedCases(s.scored), s.planned)} |`).join("\n")}

## Measures

| Measure | Tuned | Held out | Target |
|---|---|---|---|
${measureRows.join("\n")}

Cost: $${total.toFixed(4)} for the run, $${(total / (costs.length || 1)).toFixed(4)} per case on average, highest $${Math.max(0, ...costs).toFixed(4)}. A dash means no case in that set is of a kind the measure applies to.

The tuned set is what prompts and code are changed against; the held-out set measures whether a change generalises. A large gap between the two means the agent fits its tuned cases rather than the task.

## Misses (tuned set)

${misses.length ? `| Case | Kind | What failed | Workflow |\n|---|---|---|---|\n${misses.join("\n")}` : "None."}

Held-out misses: ${heldoutMisses}. They are not listed, so that nobody tunes against them; see [\`cases.mjs\`](cases.mjs) for what to do instead.
${errored.length ? `\n## Errors\n\n${errored.map((r) => `- ${r.c.id}: ${String(r.error ?? "no output").slice(0, 300)}`).join("\n")}\n` : ""}`;

  writeFileSync(outFile, md);
  console.log(md.split("## Misses")[0]);
}

// Run only as a script, so the tests can import MEASURES and tally.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
