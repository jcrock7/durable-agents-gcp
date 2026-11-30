// Parses what a sandbox Job printed into a TestRun. Logs are untrusted and can be huge or binary:
// they are decoded leniently, only a bounded tail is kept, and parsing never throws.
import { MARKER, MAX_FILES_BYTES } from "./job.js";

export type Phase = "fetch" | "install" | "test" | "done";

export interface TestRun {
  passed: boolean;
  /** The step that stopped the run; "done" when every step, tests included, succeeded. */
  phase: Phase;
  exitCode: number | null;
  summary: { total: number; failed: number; failures: Array<{ name: string; message: string }> };
  /** Unified diff of the service's package.json and pnpm-lock.yaml made by the install. */
  lockfileDiff: string;
  /**
   * The repo-relative files as they stood after the install and the patch, before the tests ran:
   * `<service>/package.json`, `<service>/pnpm-lock.yaml` and every file the patch touched. At most
   * 1 MiB as JSON; over that, empty and `error` says so. These are what a pull request pushes.
   */
  files: Array<{ path: string; content: string }>;
  /** The last 20,000 characters of the prepare and test output. */
  log: string;
  durationMs: number;
  error?: string;
}

export const LOG_LIMIT = 20_000;
const MAX_FAILURES = 50;
const MAX_MESSAGE = 2_000;
const MAX_LOCKFILE_DIFF = 100_000;
const PHASES: readonly Phase[] = ["fetch", "install", "test", "done"];

/** Hides the password in any user:password@ URL (the prepare container's proxy URL, if a tool echoes it). */
export function redactCredentials(text: string): string {
  return text.replace(/\b([a-z][a-z0-9+.-]*:\/\/[^\s:@/]*):[^\s@/]*@/gi, "$1:***@");
}

const decoder = new TextDecoder("utf-8", { fatal: false });
const decode = (b: Buffer | undefined) => (b && b.length > 0 ? decoder.decode(b) : "");

interface Marker {
  phase: Phase;
  exitCode: number | null;
  lockfileDiff: string;
  report: string;
  files: TestRun["files"];
  filesError?: string;
  error?: string;
}

const SAFE_FILE_PATH = /^[A-Za-z0-9._@+-]+(\/[A-Za-z0-9._@+-]+)*$/;

/**
 * The base64 JSON files blob. Anything malformed or unsafe, over MAX_FILES_BYTES as JSON, or holding
 * a credential in a URL (redaction would change what gets pushed) gives an error and no files.
 */
function readFiles(raw: unknown): { files: TestRun["files"]; error?: string } {
  if (typeof raw !== "string" || raw === "") return { files: [] };
  try {
    const json = Buffer.from(raw, "base64").toString("utf8");
    if (Buffer.byteLength(json, "utf8") > MAX_FILES_BYTES) return { files: [], error: `the changed files are larger than ${MAX_FILES_BYTES} bytes as JSON; none are returned` };
    const parsed: unknown = JSON.parse(json);
    if (!Array.isArray(parsed)) throw new Error("not a list");
    const files: TestRun["files"] = [];
    for (const f of parsed as Array<Record<string, unknown>>) {
      if (typeof f?.path !== "string" || typeof f.content !== "string" || !SAFE_FILE_PATH.test(f.path) || f.path.split("/").some((s) => s === "." || s === "..")) throw new Error("a malformed entry");
      if (redactCredentials(f.content) !== f.content) return { files: [], error: `${f.path} holds a URL with a credential; no files are returned` };
      files.push({ path: f.path, content: f.content });
    }
    if (Buffer.byteLength(JSON.stringify(files), "utf8") > MAX_FILES_BYTES) return { files: [], error: `the changed files are larger than ${MAX_FILES_BYTES} bytes as JSON; none are returned` };
    return { files };
  } catch (error) {
    return { files: [], error: `the changed files could not be read: ${error instanceof Error ? error.message : String(error)}` };
  }
}

function readMarker(text: string): Marker | null {
  // Only a marker at the start of a line counts: the sandbox's own JSON line can quote test output
  // that contains the marker text, and JSON never contains a raw newline.
  const prefix = `${MARKER} `;
  const nl = text.lastIndexOf(`\n${prefix}`);
  const at = nl >= 0 ? nl + 1 : text.startsWith(prefix) ? 0 : -1;
  if (at < 0) return null;
  const end = text.indexOf("\n", at);
  try {
    const raw: unknown = JSON.parse(text.slice(at + MARKER.length + 1, end < 0 ? undefined : end));
    if (typeof raw !== "object" || raw === null) return null;
    const r = raw as Record<string, unknown>;
    if (!PHASES.includes(r.phase as Phase)) return null;
    if (!(r.exitCode === null || (typeof r.exitCode === "number" && Number.isInteger(r.exitCode)))) return null;
    return {
      phase: r.phase as Phase,
      exitCode: r.exitCode as number | null,
      lockfileDiff: typeof r.lockfileDiff === "string" ? r.lockfileDiff.slice(0, MAX_LOCKFILE_DIFF) : "",
      report: typeof r.report === "string" ? r.report : "",
      ...(() => {
        const f = readFiles(r.files);
        const filesError = typeof r.filesError === "string" && r.filesError ? redactCredentials(r.filesError.slice(0, MAX_MESSAGE)) : f.error;
        return { files: filesError ? [] : f.files, ...(filesError ? { filesError } : {}) };
      })(),
      ...(typeof r.error === "string" && r.error ? { error: redactCredentials(r.error.slice(0, MAX_MESSAGE)) } : {}),
    };
  } catch {
    return null;
  }
}

/** One YAML scalar from node's TAP diagnostics: 'single', "double", plain, or a |- block on the following lines. */
function yamlValue(lines: string[], i: number, raw: string, indent: number): string {
  const v = raw.trim();
  if (/^[|>][-+]?$/.test(v)) {
    const out: string[] = [];
    for (let j = i + 1; j < lines.length; j++) {
      const l = lines[j]!;
      if (l.trim() !== "" && l.length - l.trimStart().length <= indent) break;
      out.push(l.trim());
    }
    return out.join("\n").trim();
  }
  if (v.startsWith("'") && v.endsWith("'") && v.length >= 2) return v.slice(1, -1).replace(/''/g, "'");
  if (v.startsWith('"') && v.endsWith('"') && v.length >= 2) {
    try {
      return JSON.parse(v) as string;
    } catch {
      return v.slice(1, -1);
    }
  }
  return v;
}

/** Summarises a TAP 13 report from node's test runner. */
export function parseTap(report: string): TestRun["summary"] {
  const lines = report.split("\n");
  const failures: TestRun["summary"]["failures"] = [];
  const stack: Array<{ indent: number; name: string }> = []; // enclosing "# Subtest:" names
  let leaves = 0;
  let leafFailures = 0;
  let total: number | null = null;
  let failed: number | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const indent = line.length - line.trimStart().length;
    const t = line.trim();
    const sub = /^# Subtest: (.*)$/.exec(t);
    if (sub) {
      while (stack.length && stack.at(-1)!.indent >= indent) stack.pop();
      stack.push({ indent, name: sub[1]! });
      continue;
    }
    if (indent === 0) {
      const count = /^# (tests|fail) (\d+)$/.exec(t);
      if (count) {
        if (count[1] === "tests") total = Number(count[2]);
        else failed = Number(count[2]);
        continue;
      }
    }
    const result = /^(not ok|ok) \d+(?: - (.*?))?(?: # .*)?$/.exec(t);
    if (!result) continue;
    while (stack.length && stack.at(-1)!.indent > indent) stack.pop();
    const name = result[2] ?? "";
    const parents = stack.filter((s) => s.indent < indent).map((s) => s.name);
    while (stack.length && stack.at(-1)!.indent >= indent) stack.pop();

    // The YAML block that follows: "---" ... "..." indented by two more.
    const fields: Record<string, string> = {};
    if (lines[i + 1]?.trim() === "---") {
      let j = i + 2;
      for (; j < lines.length && lines[j]!.trim() !== "..."; j++) {
        const l = lines[j]!;
        const li = l.length - l.trimStart().length;
        const kv = /^([A-Za-z_]+):(.*)$/.exec(l.trim());
        if (kv && li === indent + 2) fields[kv[1]!] = yamlValue(lines, j, kv[2]!, li);
      }
      i = j;
    }
    const isSuite = fields.type === "suite" || fields.failureType === "subtestsFailed";
    if (isSuite) continue;
    leaves++;
    if (result[1] === "not ok") {
      leafFailures++;
      if (failures.length < MAX_FAILURES) {
        failures.push({ name: [...parents, name].join(" > ").slice(0, 500), message: (fields.error ?? fields.message ?? "").slice(0, MAX_MESSAGE) });
      }
    }
  }
  return { total: total ?? leaves, failed: failed ?? leafFailures, failures };
}

/**
 * Builds a TestRun from the test container's log (where the marker is read; the last one wins, since
 * the sandbox prints its own after the tests and anything they started have stopped) and the
 * prepare container's log (shown first in `log`). durationMs is left 0 for the caller to fill.
 */
export function parseResult(testLog: Buffer, prepareLog?: Buffer): TestRun {
  try {
    const testText = decode(testLog);
    const marker = readMarker(testText);
    const testHuman = testText.includes(MARKER) ? testText.split("\n").filter((l) => !l.includes(MARKER)).join("\n") : testText;
    const human = (decode(prepareLog) + testHuman).replace(/\n{2,}$/, "\n");
    const clean = redactCredentials(human);
    const log = clean.length > LOG_LIMIT ? clean.slice(-LOG_LIMIT) : clean;
    if (!marker) {
      return { passed: false, phase: "fetch", exitCode: null, summary: { total: 0, failed: 0, failures: [] }, lockfileDiff: "", files: [], log, durationMs: 0, error: "the sandbox printed no result marker" };
    }
    return {
      passed: marker.phase === "done" && marker.exitCode === 0,
      phase: marker.phase,
      exitCode: marker.exitCode,
      summary: parseTap(marker.report),
      lockfileDiff: redactCredentials(marker.lockfileDiff),
      files: marker.files,
      log,
      durationMs: 0,
      ...(marker.error || marker.filesError ? { error: [marker.error, marker.filesError].filter(Boolean).join("; ") } : {}),
    };
  } catch (error) {
    return { passed: false, phase: "fetch", exitCode: null, summary: { total: 0, failed: 0, failures: [] }, lockfileDiff: "", files: [], log: "", durationMs: 0, error: `the sandbox output could not be read: ${String(error)}` };
  }
}
