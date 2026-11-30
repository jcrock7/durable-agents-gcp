// Fix-version choice from the npm packument and the advisories' affected ranges.
import semver from "semver";
import { affectedFor, type Fetch, type OsvVuln } from "./osv.js";

export type FixChoice = { version: string; majorBump: boolean } | { version: null; reason: string };

/** The packument fields read here; the registry's abbreviated document and a full one both carry them. */
export interface Packument {
  name?: string;
  versions?: Record<string, { deprecated?: unknown; dist?: { tarball?: string } }>;
}

export async function getPackument(fetch: Fetch, name: string): Promise<Packument> {
  const res = await fetch(`https://registry.npmjs.org/${name.replace("/", "%2f")}`, {
    redirect: "error",
    headers: { accept: "application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8" },
  });
  if (res.status === 404) throw new Error(`package ${name} not found on registry.npmjs.org`);
  if (!res.ok) throw new Error(`registry.npmjs.org ${name} failed: HTTP ${res.status}`);
  return (await res.json()) as Packument;
}

/** Orders semver strings, and tolerates the odd non-semver ECOSYSTEM version by coercing it. */
function compare(a: string, b: string): number {
  const x = semver.valid(a) ?? semver.coerce(a)?.version;
  const y = semver.valid(b) ?? semver.coerce(b)?.version;
  return x && y ? semver.compare(x, y) : 0;
}

/** True when any `affected` entry of the advisory for `pkg` covers `version`. */
export function isAffected(vuln: OsvVuln, pkg: string, version: string): boolean {
  for (const entry of affectedFor(vuln, pkg)) {
    if (entry.versions?.includes(version)) return true;
    for (const range of entry.ranges ?? []) {
      if (range.type !== "SEMVER" && range.type !== "ECOSYSTEM") continue;
      const events = [...(range.events ?? [])].sort((p, q) => {
        const a = p.introduced ?? p.fixed ?? p.last_affected ?? p.limit ?? "0";
        const b = q.introduced ?? q.fixed ?? q.last_affected ?? q.limit ?? "0";
        return a === "0" ? (b === "0" ? 0 : -1) : b === "0" ? 1 : compare(a, b);
      });
      let affected = false;
      for (const e of events) {
        if (e.introduced !== undefined && (e.introduced === "0" || compare(version, e.introduced) >= 0)) affected = true;
        if (e.fixed !== undefined && compare(version, e.fixed) >= 0) affected = false;
        if (e.last_affected !== undefined && compare(version, e.last_affected) > 0) affected = false;
      }
      if (affected) return true;
    }
  }
  return false;
}

/**
 * The smallest stable, non-deprecated release above `current` that no advisory affects: within the current major if
 * one exists, otherwise the smallest one overall (a major bump).
 */
export function chooseFix(packument: Packument, current: string, advisories: OsvVuln[]): FixChoice {
  const name = packument.name ?? "";
  const candidates = Object.entries(packument.versions ?? {})
    .filter(([v, meta]) => semver.valid(v) && semver.prerelease(v) === null && !meta?.deprecated && semver.gt(v, current))
    .map(([v]) => v)
    .sort(semver.compare);
  const clean = candidates.filter((v) => !advisories.some((a) => isAffected(a, name, v)));
  const sameMajor = clean.find((v) => semver.major(v) === semver.major(current));
  if (sameMajor) return { version: sameMajor, majorBump: false };
  const first = clean[0];
  if (first) return { version: first, majorBump: true };
  return { version: null, reason: `no stable, non-deprecated release of ${name} above ${current} is free of ${advisories.map((a) => a.id).join(", ") || "the listed advisories"}` };
}
