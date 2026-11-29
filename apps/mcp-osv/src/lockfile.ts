// pnpm lockfile v9 reader: which packages are direct dependencies, and the shortest dependency path to each other one.
import semver from "semver";
import { parse } from "yaml";

export interface Dep {
  name: string;
  version: string;
  dev: boolean;
}
export interface Skipped {
  name: string;
  spec: string;
  reason: string;
}
export interface LockedPackage extends Dep {
  /** Package names from the direct dependency down to this package; a direct dependency's path is just its own name. */
  path: string[];
}
export interface ParsedLockfile {
  direct: Dep[];
  all: LockedPackage[];
  skipped: Skipped[];
}

interface ImporterEntry {
  specifier?: string;
  version?: string;
}
interface Doc {
  importers?: Record<string, Record<string, Record<string, ImporterEntry | string> | undefined>>;
  snapshots?: Record<string, { dependencies?: Record<string, string>; optionalDependencies?: Record<string, string> } | null>;
}

/** "1.2.3(peer@2.0.0)" -> "1.2.3": pnpm appends the resolved peers in parentheses. */
const stripPeers = (version: string): string => version.replace(/\(.*$/, "");

/** Why a locked version is not a plain registry release, or undefined when it is one. */
function nonRegistryReason(version: string): string | undefined {
  if (/^(workspace|link|file|portal):/.test(version)) return "local path or workspace link";
  if (/^(https?:|git|github:|gitlab:|bitbucket:|[\w.-]+\/[\w.-]+#)/.test(version) || version.includes("codeload.github.com")) return "git or tarball URL";
  if (version.includes("@") && !semver.valid(version)) return "npm alias";
  if (!semver.valid(version)) return "not a semantic version";
  return undefined;
}

export function parseLockfile(text: string): ParsedLockfile {
  const doc = (parse(text) ?? {}) as Doc;
  const direct: Dep[] = [];
  const skipped: Skipped[] = [];
  const root = doc.importers?.["."] ?? {};

  for (const [field, dev] of [["dependencies", false], ["optionalDependencies", false], ["devDependencies", true]] as const) {
    for (const [name, raw] of Object.entries(root[field] ?? {})) {
      const entry: ImporterEntry = typeof raw === "string" ? { version: raw } : raw;
      const version = stripPeers(String(entry.version ?? ""));
      const reason = nonRegistryReason(version);
      if (reason) skipped.push({ name, spec: String(entry.specifier ?? entry.version ?? ""), reason });
      else direct.push({ name, version, dev });
    }
  }

  // Breadth-first from the direct dependencies, so each package keeps its shortest path.
  const all: LockedPackage[] = direct.map((d) => ({ ...d, path: [d.name] }));
  const seen = new Set(direct.map((d) => `${d.name}@${d.version}`));
  const skippedKeys = new Set(skipped.map((s) => `${s.name}\0${s.spec}`));
  const rootDeps = new Map<string, string>();
  for (const field of ["dependencies", "optionalDependencies", "devDependencies"]) {
    for (const [name, raw] of Object.entries(root[field] ?? {})) {
      const v = typeof raw === "string" ? raw : raw.version;
      if (v && !rootDeps.has(name)) rootDeps.set(name, String(v));
    }
  }
  const queue: Array<{ name: string; key: string; path: string[]; dev: boolean }> = direct.map((d) => ({ name: d.name, key: `${d.name}@${rootDeps.get(d.name)}`, path: [d.name], dev: d.dev }));
  for (let i = 0; i < queue.length; i++) {
    const node = queue[i]!;
    const snapshot = doc.snapshots?.[node.key];
    const children = { ...snapshot?.dependencies, ...snapshot?.optionalDependencies };
    for (const [name, rawVersion] of Object.entries(children)) {
      const full = String(rawVersion);
      const version = stripPeers(full);
      const reason = nonRegistryReason(version);
      if (reason) {
        if (!skippedKeys.has(`${name}\0${full}`)) {
          skippedKeys.add(`${name}\0${full}`);
          skipped.push({ name, spec: full, reason });
        }
        continue;
      }
      const id = `${name}@${version}`;
      if (seen.has(id)) continue;
      seen.add(id);
      const path = [...node.path, name];
      all.push({ name, version, dev: node.dev, path });
      queue.push({ name, key: `${name}@${full}`, path, dev: node.dev });
    }
  }
  return { direct, all, skipped };
}
