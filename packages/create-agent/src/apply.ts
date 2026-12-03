// Writes a FilePlan, or with dryRun only describes it. The plan was checked in full before this runs.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { CreateAgentError, type FilePlan } from "./plan.js";

/** The lines `next` removes (-) from `old` and adds (+), in file order (a longest-common-subsequence diff). */
export function lineDiff(old: string, next: string): string[] {
  const a = old.split("\n");
  const b = next.split("\n");
  // lcs[i][j]: the longest common subsequence of a[i..] and b[j..].
  const lcs = Array.from({ length: a.length + 1 }, () => new Int32Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
  const out: string[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      i++;
      j++;
    } else if (i < a.length && (j === b.length || lcs[i + 1]![j]! >= lcs[i]![j + 1]!)) out.push(`- ${a[i++]}`);
    else out.push(`+ ${b[j++]}`);
  }
  return out;
}

/**
 * The change list: `create <path>` for each new file, and `edit <path>` with the lines it removes (-) and adds (+).
 * Writes every file (creating folders) unless dryRun.
 */
export function applyPlan(root: string, plan: FilePlan, dryRun: boolean): string[] {
  for (const path of plan.creates.keys()) {
    if (existsSync(join(root, path))) throw new CreateAgentError(`${path} already exists; nothing was written.`);
  }
  const changes: string[] = [];
  for (const path of [...plan.edits.keys()].sort()) {
    const old = readFileSync(join(root, path), "utf8");
    const next = plan.edits.get(path)!;
    changes.push(`edit   ${path}`, ...lineDiff(old, next).map((l) => `         ${l}`));
  }
  for (const path of [...plan.creates.keys()].sort()) changes.push(`create ${path}`);
  if (dryRun) return changes;

  for (const [path, text] of plan.creates) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  for (const [path, text] of plan.edits) writeFileSync(join(root, path), text);
  return changes;
}
