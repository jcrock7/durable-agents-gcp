// The eval sets (sets.json): each is a generator seed, whether it is held out (never used to tune
// prompts or skills), and invoices left out. EVAL_SET picks one (default "tuned").
import { readFileSync } from "node:fs";
import { generateErp } from "../dist/data/index.js";

export const SETS = JSON.parse(readFileSync(new URL("./sets.json", import.meta.url), "utf8"));

/** The set named by EVAL_SET (default "tuned"), with its name. */
export function currentSet(env = process.env) {
  const name = env.EVAL_SET || "tuned";
  const set = SETS[name];
  if (!set) throw new Error(`unknown eval set "${name}"`);
  return { name, ...set };
}

/** The labelled exceptions of a set: generated from its seed, minus its excluded invoices. */
export function setLabels(name) {
  const set = SETS[name];
  if (!set) throw new Error(`unknown eval set "${name}"`);
  const exclude = new Set(set.exclude);
  return generateErp(set.seed).labels.filter((l) => !exclude.has(l.invoiceId));
}
