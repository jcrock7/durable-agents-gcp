// Summarise promptfoo results into a public evals.json (counts, score, cost
// and run URL only; never prompts, vars, outputs, errors or paths).
// Usage: node scripts/eval-results.mjs <results.json>... --previous <evals.json> --out <evals.json>
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { pathToFileURL } from "node:url";

export const SUITES = [
  {
    key: "invoice",
    filename: "invoice.json",
    name: "Invoice Exception Resolver",
    feature: "invoice-exception-resolver",
    threshold: 0.85,
  },
  {
    key: "research",
    filename: "research.json",
    name: "Research Agent",
    feature: "research-summarize",
    threshold: 0.85,
  },
  {
    key: "cve",
    filename: "cve.json",
    name: "CVE Remediator",
    feature: "cve-remediator",
    threshold: 1,
  },
];

export const SUITE_KEYS = [
  "name",
  "feature",
  "ranAt",
  "finished",
  "cases",
  "passed",
  "score",
  "threshold",
  "costUsd",
  "runUrl",
];

const SUITE_BY_KEY = new Map(SUITES.map((s) => [s.key, s]));
const SUITE_BY_FILE = new Map(SUITES.map((s) => [s.filename, s.key]));
const KNOWN_FEATURES = new Set(SUITES.map((s) => s.feature));
const ISO_DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/i;

const isFiniteNumber = (v) => typeof v === "number" && Number.isFinite(v);
const isNonNegInt = (v) => typeof v === "number" && Number.isInteger(v) && v >= 0;
const round4 = (n) => Math.round(n * 10_000) / 10_000;

export function suiteKeyFromFilename(filePath) {
  const key = SUITE_BY_FILE.get(basename(filePath));
  if (!key) throw new Error("Unknown suite input file.");
  return key;
}

export function buildRunUrl(env = process.env) {
  const server = env.GITHUB_SERVER_URL?.replace(/\/+$/, "");
  const repo = env.GITHUB_REPOSITORY;
  const runId = env.GITHUB_RUN_ID;
  if (!server || !repo || !runId) return null;
  const url = `${server}/${repo}/actions/runs/${runId}`;
  return url.startsWith("https://github.com/") ? url : null;
}

function parseTimestamp(value) {
  if (typeof value !== "string" || !ISO_DATETIME.test(value)) {
    throw new Error("Missing or invalid eval timestamp.");
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error("Missing or invalid eval timestamp.");
  }
  return parsed.toISOString();
}

function extractResults(raw) {
  if (raw === null || typeof raw !== "object") {
    throw new Error("Invalid promptfoo results format.");
  }
  if (Array.isArray(raw.results)) {
    return { rows: raw.results, stats: undefined, timestamp: undefined };
  }
  if (raw.results && typeof raw.results === "object" && Array.isArray(raw.results.results)) {
    return { rows: raw.results.results, stats: raw.results.stats, timestamp: raw.results.timestamp };
  }
  throw new Error("Invalid promptfoo results format.");
}

function parseOutput(row) {
  if (typeof row?.response?.output !== "string") return null;
  try {
    const parsed = JSON.parse(row.response.output);
    return parsed !== null && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

// Promptfoo sets row.error to the assertion reason on ordinary failed assertions; only treat
// row.error as a run error when there is no output (or on response.error / failureReason 2).
function hasRowError(row, output) {
  return (
    Boolean(row?.error && output === null) ||
    Boolean(row?.response?.error) ||
    row?.failureReason === 2
  );
}

function statsMatchRows(stats, rowCount) {
  if (stats === undefined || stats === null) return true;
  if (typeof stats !== "object") return false;
  const successes = stats.successes;
  const failures = stats.failures;
  const errors = stats.errors ?? 0;
  if (!isNonNegInt(successes) || !isNonNegInt(failures) || !isNonNegInt(errors)) return false;
  return successes + failures + errors === rowCount;
}

function pickSuiteKeys(entry) {
  return {
    name: entry.name,
    feature: entry.feature,
    ranAt: entry.ranAt,
    finished: entry.finished,
    cases: entry.cases,
    passed: entry.passed,
    score: entry.score,
    threshold: entry.threshold,
    costUsd: entry.costUsd ?? null,
    runUrl: entry.runUrl ?? null,
  };
}

export function summariseSuite(suiteKey, raw, env = process.env) {
  const suite = SUITE_BY_KEY.get(suiteKey);
  if (!suite) throw new Error("Unknown suite.");
  const { rows, stats, timestamp } = extractResults(raw);
  const ranAt = parseTimestamp(timestamp);

  const items = rows.map((row) => ({ row, output: parseOutput(row) }));
  const cases = items.length;
  const passed = items.filter(({ row, output }) => row?.success === true && !hasRowError(row, output)).length;
  const score = cases === 0 ? 0 : passed === cases ? 1 : Math.min(0.9999, round4(passed / cases));
  const finished =
    cases > 0 &&
    statsMatchRows(stats, cases) &&
    items.every(({ row, output }) => output !== null && !hasRowError(row, output));

  let costSum = 0;
  let hasCost = false;
  for (const { row, output } of items) {
    if (output && Object.hasOwn(output, "costUsd") && isFiniteNumber(output.costUsd)) {
      costSum += output.costUsd;
      hasCost = true;
    } else if (isFiniteNumber(row?.cost)) {
      costSum += row.cost;
      hasCost = true;
    }
  }

  return pickSuiteKeys({
    name: suite.name,
    feature: suite.feature,
    ranAt,
    finished,
    cases,
    passed,
    score,
    threshold: suite.threshold,
    costUsd: hasCost ? round4(costSum) : null,
    runUrl: buildRunUrl(env),
  });
}

export function parsePrevious(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("Previous evals file is not valid JSON.");
  }
  if (
    parsed === null ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    parsed.schemaVersion !== 1 ||
    !Array.isArray(parsed.suites)
  ) {
    throw new Error("Previous evals file has unsupported schemaVersion.");
  }
  return parsed;
}

export function mergeSuites(previous, nextEntries) {
  const prevByFeature = new Map();
  if (previous) {
    for (const entry of previous.suites) {
      if (entry && typeof entry === "object" && KNOWN_FEATURES.has(entry.feature)) {
        prevByFeature.set(entry.feature, pickSuiteKeys(entry));
      }
    }
  }
  const nextByFeature = new Map();
  for (const entry of nextEntries) {
    nextByFeature.set(entry.feature, pickSuiteKeys(entry));
  }

  const merged = [];
  for (const suite of SUITES) {
    const prev = prevByFeature.get(suite.feature);
    const next = nextByFeature.get(suite.feature);
    if (prev && next) {
      const prevTime = Date.parse(prev.ranAt);
      const nextTime = Date.parse(next.ranAt);
      merged.push(Number.isFinite(prevTime) && Number.isFinite(nextTime) && prevTime > nextTime ? prev : next);
    } else if (next) {
      merged.push(next);
    } else if (prev) {
      merged.push(prev);
    }
  }
  return merged;
}

export function buildEvalResults(inputs, previous, env = process.env) {
  const nextEntries = inputs.map(({ suiteKey, raw }) => summariseSuite(suiteKey, raw, env));
  return {
    schemaVersion: 1,
    suites: mergeSuites(previous, nextEntries),
  };
}

function parseArgs(argv) {
  const files = [];
  let previousPath = null;
  let outPath = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--previous") {
      if (i + 1 >= argv.length) throw new Error("Missing value for --previous.");
      previousPath = argv[++i];
    } else if (arg === "--out") {
      if (i + 1 >= argv.length) throw new Error("Missing value for --out.");
      outPath = argv[++i];
    } else if (arg.startsWith("--")) {
      throw new Error("Unknown argument.");
    } else {
      files.push(arg);
    }
  }
  if (!previousPath || !outPath) {
    throw new Error("Both --previous and --out are required.");
  }
  return { files, previousPath, outPath };
}

function readPreviousFile(previousPath) {
  let text;
  try {
    text = readFileSync(previousPath, "utf8");
  } catch (err) {
    if (err && typeof err === "object" && err.code === "ENOENT") return null;
    throw new Error("Failed to read previous evals file.");
  }
  return parsePrevious(text);
}

function readJsonFile(filePath) {
  let text;
  try {
    text = readFileSync(filePath, "utf8");
  } catch {
    throw new Error("Failed to read promptfoo results file.");
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("Promptfoo results file is not valid JSON.");
  }
}

function main(argv) {
  const { files, previousPath, outPath } = parseArgs(argv);
  const seen = new Set();
  const inputs = files.map((filePath) => {
    const suiteKey = suiteKeyFromFilename(filePath);
    if (seen.has(suiteKey)) throw new Error("Duplicate suite input file.");
    seen.add(suiteKey);
    return { suiteKey, raw: readJsonFile(filePath) };
  });
  const previous = readPreviousFile(previousPath);
  const result = buildEvalResults(inputs, previous, process.env);
  try {
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(result, null, 2)}\n`);
  } catch {
    throw new Error("Failed to write output file.");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : "Failed to summarise eval results.");
    process.exit(1);
  }
}
