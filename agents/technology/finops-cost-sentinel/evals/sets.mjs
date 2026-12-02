// The eval sets (sets.json): each is a generator seed for the bill, whether it is held out (never
// used to tune prompts or skills), and questions left out. EVAL_SET picks one (default "tuned").
import { readFileSync } from "node:fs";
import { generateBill } from "../dist/data/index.js";

export const SETS = JSON.parse(readFileSync(new URL("./sets.json", import.meta.url), "utf8"));

/** The set named by EVAL_SET (default "tuned"), with its name. */
export function currentSet(env = process.env) {
  const name = env.EVAL_SET || "tuned";
  const set = SETS[name];
  if (!set) throw new Error(`unknown eval set "${name}"`);
  return { name, ...set };
}

/** The labelled questions of a set: generated from its seed, minus its excluded questions. */
export function setLabels(name) {
  const set = SETS[name];
  if (!set) throw new Error(`unknown eval set "${name}"`);
  const exclude = new Set(set.exclude);
  return generateBill(set.seed).labels.filter((l) => !exclude.has(l.id));
}
