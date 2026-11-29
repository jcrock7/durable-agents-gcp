// Deterministic diff policy for model-written patches. A patch may change only source files under
// `<service>/src/`, never tests, package.json, lockfiles, CI or CODEOWNERS, may not import a package
// the service does not already depend on, and must stay within `maxLines` changed lines.
//
// The parser is deliberately strict: GNU patch reads file names from several header forms
// (`Index:`, context diffs, git renames and copies), so anything but plain unified headers, plus
// git's `diff --git`/`index`/file-mode lines for regular files, is refused as "does not parse".
import { builtinModules } from "node:module";

export type PolicyResult =
  | { ok: true; files: string[]; lines: number; unchecked?: "imports"[] }
  | { ok: false; violations: string[]; unchecked?: "imports"[] };

interface FilePatch {
  oldPath: string | null; // null for /dev/null (file created)
  newPath: string | null; // null for /dev/null (file deleted)
  added: string[];
  removed: number;
}

class DiffParseError extends Error {}

const SOURCE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
const LOCKFILES = ["pnpm-lock.yaml", "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "bun.lockb", "bun.lock"];
const SAFE_PATH = /^[A-Za-z0-9._@+-]+(\/[A-Za-z0-9._@+-]+)*$/;
const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const REGULAR_MODE = /^(new|deleted) file mode 100(644|755)$/;

/** `--- a/path` / `+++ b/path`, with an optional tab-separated timestamp. */
function headerPath(line: string, prefix: "--- " | "+++ ", strip: "a/" | "b/"): string | null {
  const raw = line.slice(prefix.length).split("\t")[0]!;
  if (raw === "/dev/null") return null;
  if (!raw.startsWith(strip)) throw new DiffParseError(`file header "${line.slice(0, 200)}" does not start with ${prefix}${strip}`);
  return raw.slice(strip.length);
}

function parseDiff(diff: string): FilePatch[] {
  const lines = diff.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const files: FilePatch[] = [];
  let gitHeader = false;
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (line.startsWith("diff --git ")) {
      gitHeader = true;
      i++;
      continue;
    }
    if (gitHeader && (line.startsWith("index ") || REGULAR_MODE.test(line))) {
      i++;
      continue;
    }
    if (line.startsWith("--- ")) {
      const next = lines[i + 1];
      if (next === undefined || !next.startsWith("+++ ")) throw new DiffParseError(`"--- " header at line ${i + 1} has no "+++ " line after it`);
      const file: FilePatch = { oldPath: headerPath(line, "--- ", "a/"), newPath: headerPath(next, "+++ ", "b/"), added: [], removed: 0 };
      if (file.oldPath === null && file.newPath === null) throw new DiffParseError(`both sides of the header at line ${i + 1} are /dev/null`);
      if (file.oldPath !== null && file.newPath !== null && file.oldPath !== file.newPath) throw new DiffParseError(`header at line ${i + 1} renames ${file.oldPath} to ${file.newPath}`);
      i += 2;
      let hunks = 0;
      while (i < lines.length && lines[i]!.startsWith("@@")) {
        const m = HUNK.exec(lines[i]!);
        if (!m) throw new DiffParseError(`bad hunk header at line ${i + 1}`);
        let oldLeft = m[2] === undefined ? 1 : Number(m[2]);
        let newLeft = m[4] === undefined ? 1 : Number(m[4]);
        i++;
        while (oldLeft > 0 || newLeft > 0) {
          const l = lines[i];
          if (l === undefined) throw new DiffParseError("the diff ends inside a hunk");
          if (l.startsWith("+")) {
            file.added.push(l.slice(1));
            newLeft--;
          } else if (l.startsWith("-")) {
            file.removed++;
            oldLeft--;
          } else if (l.startsWith(" ") || l === "") {
            oldLeft--;
            newLeft--;
          } else if (!l.startsWith("\\")) {
            throw new DiffParseError(`unexpected line ${i + 1} inside a hunk`);
          }
          if (oldLeft < 0 || newLeft < 0) throw new DiffParseError(`hunk ending at line ${i + 1} does not match its line counts`);
          i++;
        }
        while (i < lines.length && lines[i]!.startsWith("\\")) i++;
        hunks++;
      }
      if (hunks === 0) throw new DiffParseError(`file ${file.newPath ?? file.oldPath} has no hunks`);
      files.push(file);
      gitHeader = false;
      continue;
    }
    throw new DiffParseError(`unexpected line ${i + 1}: "${line.slice(0, 80)}"`);
  }
  if (files.length === 0) throw new DiffParseError("no file headers (--- a/… and +++ b/…) found");
  return files;
}

function pathViolation(path: string, service: string): string | null {
  const segments = path.split("/");
  if (!SAFE_PATH.test(path) || segments.some((s) => s === "." || s === "..")) return `${path}: path is not allowed (only plain relative paths without "." or ".." segments)`;
  const base = segments.at(-1)!;
  if (base === "CODEOWNERS") return `${path} touches CODEOWNERS`;
  if (segments[0] === ".github" || segments[0] === ".circleci" || base === ".gitlab-ci.yml") return `${path} touches CI`;
  if (base === "package.json") return `${path} touches package.json`;
  if (LOCKFILES.includes(base)) return `${path} touches the lockfile`;
  if (segments.some((s) => s === "test" || s === "tests" || s === "__tests__" || s === "__mocks__") || /\.(test|spec)\.[^.]+$/.test(base)) return `${path} touches a test file`;
  if (segments[0] !== service || segments[1] !== "src" || segments.length < 3) return `${path} is outside the service's source directory (${service}/src/)`;
  if (!SOURCE_EXTENSIONS.some((ext) => base.endsWith(ext))) return `${path} is not a source file (${SOURCE_EXTENSIONS.join(", ")})`;
  return null;
}

const IMPORT_PATTERNS = [
  /\bimport\s+[^'"`;]*?\s+from\s*["']([^"']+)["']/g, // import x from "y", import { a } from "y"
  /\bexport\s+[^'"`;]*?\s+from\s*["']([^"']+)["']/g, // export * from "y"
  /\bimport\s*["']([^"']+)["']/g, // import "y"
  /\bimport\s*\(\s*["']([^"']+)["']/g, // import("y")
  /\brequire\s*\(\s*["']([^"']+)["']/g, // require("y")
];
const BUILTINS = new Set(builtinModules);

/** The package a bare specifier names, or null for relative, absolute, node: and builtin specifiers. */
function packageOf(specifier: string): string | null {
  if (/^[./#]/.test(specifier) || specifier.startsWith("node:") || /^[a-z][a-z0-9+.-]*:/i.test(specifier)) return null;
  const parts = specifier.split("/");
  const name = specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]!;
  return BUILTINS.has(name) || BUILTINS.has(specifier) ? null : name;
}

function dependencyNames(packageJson: string): Set<string> {
  const pkg: unknown = JSON.parse(packageJson);
  if (typeof pkg !== "object" || pkg === null || Array.isArray(pkg)) throw new Error("not a JSON object");
  const names = new Set<string>();
  for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
    const deps = (pkg as Record<string, unknown>)[field];
    if (typeof deps === "object" && deps !== null) for (const name of Object.keys(deps)) names.add(name);
  }
  return names;
}

/**
 * Checks a unified diff (paths relative to the repo root, `a/` and `b/` prefixes) against the policy.
 * Without `packageJson` (the service's package.json text) the new-import check is skipped, and the
 * result says so with `unchecked: ["imports"]`.
 */
export function checkDiffPolicy(diff: string, service: string, maxLines: number, packageJson?: string): PolicyResult {
  const unchecked = packageJson === undefined ? { unchecked: ["imports" as const] } : {};
  let files: FilePatch[];
  try {
    files = parseDiff(diff);
  } catch (error) {
    if (!(error instanceof DiffParseError)) throw error;
    return { ok: false, violations: [`the diff does not parse: ${error.message}`], ...unchecked };
  }

  const violations: string[] = [];
  const paths = [...new Set(files.flatMap((f) => [f.oldPath, f.newPath]).filter((p): p is string => p !== null))].sort();
  for (const path of paths) {
    const v = pathViolation(path, service);
    if (v) violations.push(v);
  }

  // A deletion cannot be pushed (push_files writes files, it never removes one), so the pull request
  // would differ from what was tested.
  for (const f of files) if (f.newPath === null) violations.push(`${f.oldPath}: the patch deletes the file; a patch may only change or add files`);

  const lines = files.reduce((n, f) => n + f.added.length + f.removed, 0);
  if (lines > maxLines) violations.push(`the patch changes ${lines} lines, more than the limit of ${maxLines}`);

  if (packageJson !== undefined) {
    let deps: Set<string> | null = null;
    try {
      deps = dependencyNames(packageJson);
    } catch (error) {
      violations.push(`the service's package.json does not parse: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (deps) {
      for (const file of files) {
        if (file.newPath === null) continue;
        const missing = new Set<string>();
        for (const line of file.added) {
          for (const pattern of IMPORT_PATTERNS) {
            for (const m of line.matchAll(pattern)) {
              const pkg = packageOf(m[1]!);
              if (pkg !== null && !deps.has(pkg)) missing.add(pkg);
            }
          }
        }
        for (const pkg of [...missing].sort()) violations.push(`${file.newPath} imports ${pkg}, which is not a dependency in the service's package.json`);
      }
    }
  }

  if (violations.length > 0) return { ok: false, violations, ...unchecked };
  return { ok: true, files: paths, lines, ...unchecked };
}
