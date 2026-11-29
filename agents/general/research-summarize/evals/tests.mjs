// One promptfoo test per labelled question (cases.mjs).
//   EVAL_SET=tuned | heldout | all (default all; RESULTS.md reports the two sets apart)
//   EVAL_CASES=id,id   only these cases
//   EVAL_LIMIT=n       only the first n
import { CASES } from "./cases.mjs";

export function selectCases(env = process.env) {
  const set = env.EVAL_SET || "all";
  if (!["tuned", "heldout", "all"].includes(set)) throw new Error(`EVAL_SET must be tuned, heldout or all (got '${set}')`);
  let cases = CASES.filter((c) => set === "all" || c.set === set);
  if (env.EVAL_CASES) {
    const wanted = new Set(env.EVAL_CASES.split(","));
    cases = cases.filter((c) => wanted.has(c.id));
  }
  if (env.EVAL_LIMIT) cases = cases.slice(0, Number(env.EVAL_LIMIT));
  return cases;
}

export default function tests() {
  return selectCases().map((c) => ({
    description: `${c.set} ${c.kind} ${c.id}`,
    // Strings only: promptfoo expands an array-valued var into one test per value, so the
    // labels (facts, patterns) are looked up by id in cases.mjs instead of passed here.
    vars: { id: c.id, set: c.set, kind: c.kind, question: c.question },
  }));
}
