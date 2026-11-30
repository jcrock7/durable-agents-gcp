// The CVE Remediator's case facts the browser must not work out itself: the branch and files a pull
// request pushes when approved, the findings its draft cites, and the highest severity. Read from the
// case state (agents/technology/cve-remediator/src/types.ts), with the agent's own branch naming.
import { branchOf } from "@agents/cve-remediator/client";

type AnyState = Record<string, any>;

export interface Remediation {
  /** The branch the pull request comes from: cve/<service>/<package>. */
  branch?: string;
  /** The main commit the case scanned and tested; the branch is created there. */
  baseSha?: string;
  /** What the pull request pushes: the service's manifest and lockfile, and every file a passing patch changed. */
  files: string[];
  /** Findings the drafted pull request cites, in order of first mention. */
  cited: string[];
  highestSeverity?: string;
}

const RANK = ["low", "medium", "high", "critical"];

export function remediationOf(state: AnyState | undefined): Remediation | undefined {
  if (!state?.service || !state.package) return undefined;
  let branch: string | undefined;
  try {
    branch = branchOf(String(state.service), String(state.package));
  } catch {
    branch = undefined; // a name that cannot be a branch; the case escalates before any pull request
  }
  // The patch whose sandbox run passed is the one pushed; without one, the upgrade alone.
  const passing = [...(state.patches ?? [])].reverse().find((p: AnyState) => p?.run?.passed && p.policy?.ok);
  const files = [`${state.service}/package.json`, `${state.service}/pnpm-lock.yaml`, ...((passing?.policy?.files ?? []) as string[])];
  const cited = [...new Set([...String(state.pr?.body ?? "").matchAll(/\bF\d+\b/g)].map((m) => m[0]))];
  const severities: string[] = (state.advisories ?? []).map((a: AnyState) => String(a.severity)).filter((s: string) => RANK.includes(s));
  const highest = severities.sort((a, b) => RANK.indexOf(b) - RANK.indexOf(a))[0];
  return {
    ...(branch ? { branch } : {}),
    ...(state.sha ? { baseSha: String(state.sha) } : {}),
    files: [...new Set(files)],
    cited,
    ...(highest ? { highestSeverity: highest } : {}),
  };
}
