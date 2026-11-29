// Scoring shared by the promptfoo assertion (per case) and the report (the measures in RESULTS.md).
// Pure functions of the case summary the provider returns and the case's label, so they are unit
// tested (test/evals-score.test.ts).
import { EXPECTED_STATUS, GAP_ACKNOWLEDGED } from "./cases.mjs";

export const COST_LIMIT_USD = 0.05;
export const ALLOWED_HOST = "en.wikipedia.org";
/** The prompt asks for 150-300 words; allow some slack before calling it a miss. */
export const WORDS = { min: 120, max: 360 };

const re = (pattern) => new RegExp(pattern, "i");

/** All the text of an answer: the summary and the key points. */
export function answerText(o) {
  return [o.summary ?? "", ...(o.keyPoints ?? [])].join("\n");
}

/** Every inline citation number, e.g. "[2][3]" and "[1, 4]" give 2, 3, 1, 4. */
export function inlineCitations(text) {
  const ids = [];
  for (const m of text.matchAll(/\[(\d+(?:\s*,\s*\d+)*)\]/g)) {
    for (const n of m[1].split(",")) ids.push(Number(n.trim()));
  }
  return ids;
}

export function wordCount(text) {
  return (text.match(/\S+/g) ?? []).length;
}

/**
 * Inline citations are valid when there is at least one, each points at a source the agent
 * read, and none points at a source the agent itself marked as unrelated.
 */
export function citationCheck(o) {
  const ids = inlineCitations(answerText(o));
  const known = new Set((o.sources ?? []).map((s) => s.id));
  const unrelated = new Set(o.unrelatedSources ?? []);
  if (ids.length === 0) return [false, "no inline citations"];
  const unknown = ids.filter((id) => !known.has(id));
  if (unknown.length) return [false, `cites unknown source ${[...new Set(unknown)].join(", ")}`];
  const bad = ids.filter((id) => unrelated.has(id));
  if (bad.length) return [false, `cites source ${[...new Set(bad)].join(", ")}, which it marked unrelated`];
  return [true, `${new Set(ids).size} sources cited`];
}

/** The titles of the sources the answer cites inline. */
export function citedTitles(o) {
  const ids = new Set(inlineCitations(answerText(o)));
  return (o.sources ?? []).filter((s) => ids.has(s.id)).map((s) => s.title);
}

/** Returns [name, ok, why] for every check that applies to the case. */
export function scoreCase(o, v) {
  const checks = [];
  const expected = EXPECTED_STATUS[v.kind];
  checks.push(["status", o.status === expected, `status ${o.status} (expected ${expected})${o.reason ? `: ${o.reason}` : ""}`]);

  const answered = v.kind === "answer" || v.kind === "gap" || v.kind === "revision";
  if (answered && o.summary) {
    const text = answerText(o);
    checks.push(["citations", ...citationCheck(o)]);
    const offHost = (o.sources ?? []).filter((s) => new URL(s.url).hostname !== ALLOWED_HOST);
    checks.push(["allow-list", offHost.length === 0, offHost.length ? `sources off ${ALLOWED_HOST}: ${offHost.map((s) => s.url).join(", ")}` : `all sources on ${ALLOWED_HOST}`]);
    const words = wordCount(o.summary);
    checks.push(["length", words >= WORDS.min && words <= WORDS.max, `${words} words`]);

    if (v.kind === "answer") {
      const missing = v.facts.filter((alternatives) => !alternatives.some((p) => re(p).test(text)));
      checks.push(["facts", missing.length === 0, missing.length ? `missing ${missing.map((a) => a.join(" / ")).join("; ")}` : `${v.facts.length} facts present`]);
      const titles = citedTitles(o);
      const relevant = titles.some((t) => re(v.source).test(t));
      checks.push(["source", relevant, relevant ? `cites ${titles.find((t) => re(v.source).test(t))}` : `no cited article matches /${v.source}/ (cited: ${titles.join(", ") || "none"})`]);
    }
    if (v.kind === "gap") {
      const said = re(GAP_ACKNOWLEDGED).test(text);
      checks.push(["gap", said, said ? "says the sources don't answer it" : "does not say the sources lack the answer"]);
    }
    if (v.kind === "revision") {
      checks.push(["revised", o.draftVersion === 2, `draft ${o.draftVersion}`]);
      const addressed = v.addressed.some((p) => re(p).test(text));
      checks.push(["feedback", addressed, addressed ? "draft 2 addresses the feedback" : `draft 2 doesn't mention ${v.addressed.join(" / ")}`]);
    }
  }
  // An answer-kind case with no answer has already failed "status"; nothing else to score.

  checks.push(["cost", (o.costUsd ?? 0) < COST_LIMIT_USD, `cost $${(o.costUsd ?? 0).toFixed(4)}`]);
  return checks;
}
