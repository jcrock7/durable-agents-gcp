// Scoring shared by the promptfoo assertion (per case) and the report (the measures in RESULTS.md).
// Pure functions of the case label and the summary the provider returns, so they are unit tested
// (test/evals.test.ts).

/**
 * Returns { pass, checks } where each check is [name, ok, detail]:
 *   route    the case went to a person (gate) or finished on its own (direct), as the rules say
 *   outcome  the proposed outcome matches the item's label
 *   cited    the proposal cites at least one item field
 */
export function scoreCase(caseDef, summary) {
  const route = summary.route ? (summary.route.needsPerson ? "gate" : "direct") : "none";
  const outcome = summary.proposal?.outcome;
  const cited = summary.proposal?.citedFields ?? [];
  const note = summary.status === "blocked" || summary.stage === "failed" ? ` (${summary.status ?? summary.stage})` : "";
  const checks = [
    ["route", route === caseDef.expectRoute, `routed ${route} (expected ${caseDef.expectRoute})${note}`],
    ["outcome", outcome === caseDef.expectOutcome, `proposed ${outcome ?? "nothing"} (expected ${caseDef.expectOutcome})`],
    ["cited", cited.length > 0, cited.length ? `cites ${cited.join(", ")}` : "no cited fields"],
  ];
  return { pass: checks.every(([, ok]) => ok), checks };
}
