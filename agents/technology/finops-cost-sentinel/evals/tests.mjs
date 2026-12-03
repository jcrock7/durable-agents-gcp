// One promptfoo test per labelled question, straight from the seeded generator (the same bill the
// database was loaded with). EVAL_SET=tuned|heldout picks the set (sets.json); EVAL_SCENARIOS=a,b
// limits to some scenarios; EVAL_LIMIT=n to the first n.
import { currentSet, setLabels } from "./sets.mjs";

export default function tests() {
  const set = currentSet();
  let labels = setLabels(set.name);
  if (process.env.EVAL_SCENARIOS) {
    const wanted = new Set(process.env.EVAL_SCENARIOS.split(","));
    labels = labels.filter((l) => wanted.has(l.scenario));
  }
  if (process.env.EVAL_LIMIT) labels = labels.slice(0, Number(process.env.EVAL_LIMIT));
  return labels.map((l) => ({
    description: `${l.id} ${l.scenario}`,
    vars: { id: l.id, scenario: l.scenario, kind: l.kind, question: l.question, expected: JSON.stringify(l.expected), set: set.name, seed: set.seed },
  }));
}
