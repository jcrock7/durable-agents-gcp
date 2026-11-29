// OSV (api.osv.dev): advisory lookup and severity mapping.
import semver from "semver";

export type Fetch = typeof globalThis.fetch;
export type Severity = "low" | "medium" | "high" | "critical";

export interface Advisory {
  id: string;
  aliases: string[];
  summary: string;
  severity: Severity;
  cvss?: number;
  fixedIn: string[];
}
export interface Hit {
  package: string;
  version: string;
  advisories: Advisory[];
}

/** The parts of an OSV record this server reads. */
export interface OsvVuln {
  id: string;
  summary?: string;
  details?: string;
  aliases?: string[];
  severity?: Array<{ type: string; score: string }>;
  database_specific?: { severity?: string };
  references?: Array<{ type?: string; url: string }>;
  affected?: OsvAffected[];
}
export interface OsvAffected {
  package?: { name?: string; ecosystem?: string };
  ranges?: Array<{ type: string; events?: Array<{ introduced?: string; fixed?: string; last_affected?: string; limit?: string }> }>;
  versions?: string[];
}

const OSV = "https://api.osv.dev/v1";
const MAX_PAGES = 10;

async function osvJson(fetch: Fetch, url: string, init?: RequestInit): Promise<{ status: number; body: any }> {
  const res = await fetch(url, { ...init, redirect: "error", headers: { "content-type": "application/json", ...init?.headers } });
  if (res.status === 404) return { status: 404, body: undefined };
  if (!res.ok) throw new Error(`OSV ${init?.method ?? "GET"} ${new URL(url).pathname} failed: HTTP ${res.status}`);
  return { status: res.status, body: await res.json() };
}

/** Every advisory that affects `name@version`, following OSV's paging. */
export async function queryPackage(fetch: Fetch, name: string, version: string): Promise<OsvVuln[]> {
  const vulns: OsvVuln[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const { body } = await osvJson(fetch, `${OSV}/query`, {
      method: "POST",
      body: JSON.stringify({ package: { name, ecosystem: "npm" }, version, ...(pageToken ? { page_token: pageToken } : {}) }),
    });
    vulns.push(...((body?.vulns as OsvVuln[] | undefined) ?? []));
    pageToken = body?.next_page_token;
    if (!pageToken) break;
  }
  return vulns;
}

export async function getVuln(fetch: Fetch, id: string): Promise<OsvVuln> {
  const { status, body } = await osvJson(fetch, `${OSV}/vulns/${encodeURIComponent(id)}`);
  if (status === 404) throw new Error(`advisory ${id} not found`);
  return body as OsvVuln;
}

const GHSA_LEVELS: Record<string, Severity> = { LOW: "low", MODERATE: "medium", MEDIUM: "medium", HIGH: "high", CRITICAL: "critical" };

const band = (score: number): Severity => (score >= 9 ? "critical" : score >= 7 ? "high" : score >= 4 ? "medium" : "low");

/** CVSS 3.x base score from a vector string; undefined when the vector is not a complete v3 vector. */
export function cvss3Score(vector: string): number | undefined {
  if (!/^CVSS:3\.[01]\//.test(vector)) return undefined;
  const m = Object.fromEntries(vector.split("/").slice(1).map((p) => p.split(":") as [string, string]));
  const changed = m.S === "C";
  const av = { N: 0.85, A: 0.62, L: 0.55, P: 0.2 }[m.AV as string];
  const ac = { L: 0.77, H: 0.44 }[m.AC as string];
  const pr = { N: 0.85, L: changed ? 0.68 : 0.62, H: changed ? 0.5 : 0.27 }[m.PR as string];
  const ui = { N: 0.85, R: 0.62 }[m.UI as string];
  const cia = (k: string) => ({ H: 0.56, L: 0.22, N: 0 })[m[k] as "H" | "L" | "N"];
  const [c, i, a] = [cia("C"), cia("I"), cia("A")];
  if ([av, ac, pr, ui, c, i, a].some((x) => x === undefined) || (m.S !== "U" && m.S !== "C")) return undefined;
  const iss = 1 - (1 - c!) * (1 - i!) * (1 - a!);
  const impact = changed ? 7.52 * (iss - 0.029) - 3.25 * (iss - 0.02) ** 15 : 6.42 * iss;
  const exploitability = 8.22 * av! * ac! * pr! * ui!;
  if (impact <= 0) return 0;
  const raw = Math.min(changed ? 1.08 * (impact + exploitability) : impact + exploitability, 10);
  const int = Math.round(raw * 100_000);
  return int % 10_000 === 0 ? int / 100_000 : (Math.floor(int / 10_000) + 1) / 10;
}

/**
 * Severity band and CVSS v3 score of an advisory. GHSA's own rating (`database_specific.severity`) decides the band
 * when present; otherwise the band comes from the CVSS v3 base score. With neither (CVSS v4 only, or no rating),
 * the band is "medium": unknown must not fall below the agent's severity threshold.
 */
export function severityOf(v: Pick<OsvVuln, "severity" | "database_specific">): { severity: Severity; cvss?: number } {
  const vector = v.severity?.find((s) => s.type === "CVSS_V3")?.score;
  const cvss = vector ? cvss3Score(vector) : undefined;
  const ghsa = GHSA_LEVELS[String(v.database_specific?.severity ?? "").toUpperCase()];
  const severity = ghsa ?? (cvss !== undefined ? band(cvss) : "medium");
  return cvss === undefined ? { severity } : { severity, cvss };
}

/** Affected entries for `pkg` (or every npm entry when `pkg` is omitted). */
export function affectedFor(v: OsvVuln, pkg?: string): OsvAffected[] {
  return (v.affected ?? []).filter((a) => (a.package?.ecosystem ?? "npm") === "npm" && (pkg === undefined || a.package?.name === pkg));
}

export function toAdvisory(v: OsvVuln, pkg?: string): Advisory {
  const fixed = new Set<string>();
  for (const a of affectedFor(v, pkg)) {
    for (const r of a.ranges ?? []) {
      if (r.type !== "SEMVER" && r.type !== "ECOSYSTEM") continue;
      for (const e of r.events ?? []) if (e.fixed) fixed.add(e.fixed);
    }
  }
  const fixedIn = [...fixed].sort((x, y) => (semver.valid(x) && semver.valid(y) ? semver.compare(x, y) : x.localeCompare(y)));
  const summary = v.summary?.trim() || v.details?.trim().split("\n")[0] || v.id;
  return { id: v.id, aliases: v.aliases ?? [], summary, ...severityOf(v), fixedIn };
}
