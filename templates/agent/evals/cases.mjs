// Labelled cases for the agent's evals, in two sets (evals/sets.json):
//
//   tuned    the cases we look at when changing prompts, models or code. Misses are listed in
//            RESULTS.md so they can be worked on.
//   heldout  cases kept out of tuning: they measure whether a change generalises or only fits
//            the tuned cases. RESULTS.md gives their scores but never lists their misses, and
//            prompts must not be changed to fix one. If a held-out case has to be looked at,
//            change its seed in sets.json (and in the MCP server) rather than tuning to it.
//
// Each case is derived from the synthetic items the stub MCP server serves (same seed, same
// first id): the expected outcome is the item's label, the expected route follows from the
// routing rules applied to that outcome.
import { readFileSync } from "node:fs";
import { generateItems, FIRST_ID } from "@agents/mcp-starter";
import { route } from "../dist/route.js";

export const SETS = JSON.parse(readFileSync(new URL("./sets.json", import.meta.url), "utf8"));

/** The labelled cases of one set: { id, itemId, expectRoute, expectOutcome }. */
export function casesFor(set) {
  const def = SETS[set];
  if (!def) throw new Error(`unknown eval set '${set}' (tuned or heldout)`);
  return generateItems(def.seed, 40, FIRST_ID[set])
    .filter((item) => !def.exclude.includes(item.id))
    .map((item) => ({
      id: `${set}-${item.id}`,
      itemId: item.id,
      expectRoute: route(item, { outcome: item.label }).needsPerson ? "gate" : "direct",
      expectOutcome: item.label,
    }));
}

/** Every case with its set, tuned first. */
export const CASES = ["tuned", "heldout"].flatMap((set) => casesFor(set).map((c) => ({ ...c, set })));

const BY_ID = new Map(CASES.map((c) => [c.id, c]));

/** The labelled case for an id; throws on an unknown id. */
export function caseById(id) {
  const c = BY_ID.get(id);
  if (!c) throw new Error(`unknown eval case '${id}'`);
  return c;
}
