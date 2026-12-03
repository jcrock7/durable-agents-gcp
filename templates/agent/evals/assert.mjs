// promptfoo assertion: a case passes when every check passes.
import { caseById } from "./cases.mjs";
import { scoreCase } from "./score.mjs";

export default function (output, context) {
  let summary;
  try {
    summary = JSON.parse(output);
  } catch {
    return { pass: false, score: 0, reason: `not a case summary: ${String(output).slice(0, 200)}` };
  }
  const { pass, checks } = scoreCase(caseById(context.vars.id), summary);
  const failed = checks.filter(([, ok]) => !ok);
  return {
    pass,
    score: (checks.length - failed.length) / checks.length,
    reason: checks.map(([name, ok, why]) => `${ok ? "ok" : "FAIL"} ${name}: ${why}`).join("; "),
  };
}
