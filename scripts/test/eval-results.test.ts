import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildEvalResults,
  buildRunUrl,
  mergeSuites,
  parsePrevious,
  SUITE_KEYS,
  suiteKeyFromFilename,
  summariseSuite,
} from "../eval-results.mjs";

const SCRIPT = resolve("scripts/eval-results.mjs");
const ENV_GH = {
  GITHUB_SERVER_URL: "https://github.com",
  GITHUB_REPOSITORY: "octo/app-one",
  GITHUB_RUN_ID: "987654",
};

function makeRow(over: Record<string, unknown> = {}) {
  return {
    vars: { secretVar: "VAR_LEAK_MARKER" },
    prompt: { raw: "PROMPT_LEAK_MARKER" },
    success: true,
    failureReason: 0,
    response: { output: JSON.stringify({ status: "ok", text: "OUTPUT_LEAK_MARKER", costUsd: 0.0025 }) },
    ...over,
  };
}

function makeResults(rows: Array<Record<string, unknown>>, over: Record<string, unknown> = {}) {
  const successes = rows.filter((r) => r.success === true).length;
  const failures = rows.length - successes;
  return {
    results: {
      timestamp: "2027-01-01T06:17:00.000Z",
      stats: { successes, failures, errors: 0 },
      results: rows,
      ...over,
    },
  };
}

const tempDirs: string[] = [];
function makeTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "eval-results-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("eval-results", () => {
  it("computes counts, score, cost, metadata and runUrl", () => {
    const raw = makeResults([
      makeRow(),
      makeRow({ response: { output: JSON.stringify({ status: "ok", costUsd: 0.00123 }) } }),
      makeRow({ cost: 0.005, response: { output: JSON.stringify({ status: "ok" }) } }),
      makeRow({ success: false, response: { output: JSON.stringify({ status: "bad", costUsd: 0.001 }) } }),
    ]);

    const entry = summariseSuite("invoice", raw, ENV_GH);

    expect(entry).toEqual({
      name: "Invoice Exception Resolver",
      feature: "invoice-exception-resolver",
      ranAt: "2027-01-01T06:17:00.000Z",
      finished: true,
      cases: 4,
      passed: 3,
      score: 0.75,
      threshold: 0.85,
      costUsd: 0.0097,
      runUrl: "https://github.com/octo/app-one/actions/runs/987654",
    });
  });

  it("treats a failed assertion with output and row.error as a failed case that finished", () => {
    const raw = makeResults([
      makeRow(),
      makeRow({
        success: false,
        failureReason: 1,
        error: "ERROR_LEAK_ASSERTION_REASON",
        response: { output: JSON.stringify({ status: "wrong", costUsd: 0.002 }) },
      }),
    ]);

    const entry = summariseSuite("research", raw, ENV_GH);

    expect(entry.finished).toBe(true);
    expect(entry.cases).toBe(2);
    expect(entry.passed).toBe(1);
    expect(entry.score).toBe(0.5);
    expect(entry.threshold).toBe(0.85);
    expect(JSON.stringify(entry)).not.toContain("ERROR_LEAK_ASSERTION_REASON");
  });

  it("marks finished false for errored rows, missing output, empty rows, or mismatched stats", () => {
    const errorNoOutput = makeResults([
      makeRow(),
      makeRow({ success: false, error: "ERROR_LEAK_TIMEOUT", response: { output: "" } }),
    ]);
    expect(summariseSuite("invoice", errorNoOutput, ENV_GH).finished).toBe(false);

    const responseError = makeResults([
      makeRow({ success: false, response: { error: "ERROR_LEAK_PROVIDER", output: JSON.stringify({ ok: true }) } }),
    ]);
    expect(summariseSuite("invoice", responseError, ENV_GH).finished).toBe(false);

    const failureReason2 = makeResults([
      makeRow({ success: false, failureReason: 2, response: { output: JSON.stringify({ ok: true }) } }),
    ]);
    expect(summariseSuite("invoice", failureReason2, ENV_GH).finished).toBe(false);

    const unparsableOutput = makeResults([
      makeRow({ response: { output: "not-json" } }),
    ]);
    expect(summariseSuite("invoice", unparsableOutput, ENV_GH).finished).toBe(false);

    const empty = makeResults([]);
    const emptyEntry = summariseSuite("cve", empty, ENV_GH);
    expect(emptyEntry.finished).toBe(false);
    expect(emptyEntry.score).toBe(0);
    expect(emptyEntry.cases).toBe(0);
    expect(emptyEntry.passed).toBe(0);

    const mismatchedStats = makeResults([makeRow(), makeRow()], {
      stats: { successes: 1, failures: 0, errors: 0 },
    });
    expect(summariseSuite("research", mismatchedStats, ENV_GH).finished).toBe(false);
  });

  it("never rounds score up to 1 when a case failed", () => {
    const rows = Array.from({ length: 100_000 }, (_, i) =>
      i === 0 ? makeRow({ success: false, response: { output: JSON.stringify({ status: "miss" }) } }) : makeRow({ response: { output: JSON.stringify({ status: "ok" }) } }),
    );
    const entry = summariseSuite("cve", makeResults(rows), ENV_GH);

    expect(entry.passed).toBe(99_999);
    expect(entry.cases).toBe(100_000);
    expect(entry.score).toBe(0.9999);
    expect(entry.score).toBeLessThan(1);
  });

  it("returns costUsd null when no row has a numeric cost", () => {
    const raw = makeResults([
      makeRow({ response: { output: JSON.stringify({ status: "ok" }) } }),
      makeRow({ cost: "0.01", response: { output: JSON.stringify({ status: "ok", costUsd: "bad" }) } }),
    ]);

    expect(summariseSuite("research", raw, ENV_GH).costUsd).toBeNull();
  });

  it("builds runUrl only when all GitHub vars are set and result starts with https://github.com/", () => {
    expect(buildRunUrl(ENV_GH)).toBe("https://github.com/octo/app-one/actions/runs/987654");
    expect(buildRunUrl({ ...ENV_GH, GITHUB_SERVER_URL: "https://ghe.example.com" })).toBeNull();
    expect(buildRunUrl({ ...ENV_GH, GITHUB_SERVER_URL: "https://github.com.example.com" })).toBeNull();
    expect(buildRunUrl({ GITHUB_SERVER_URL: "https://github.com", GITHUB_REPOSITORY: "octo/app-one" })).toBeNull();
  });

  it("keeps previous entries for suites without input and strips unknown keys", () => {
    const prev = parsePrevious(
      JSON.stringify({
        schemaVersion: 1,
        suites: [
          {
            name: "Research Agent",
            feature: "research-summarize",
            ranAt: "2026-12-25T06:17:00.000Z",
            finished: true,
            cases: 25,
            passed: 23,
            score: 0.92,
            threshold: 0.85,
            costUsd: 0.031,
            runUrl: null,
            extraLeak: "SHOULD_BE_DROPPED",
          },
          {
            name: "Unknown Suite",
            feature: "other-agent",
            ranAt: "2026-12-25T06:17:00.000Z",
            finished: true,
            cases: 1,
            passed: 1,
            score: 1,
            threshold: 1,
            costUsd: null,
            runUrl: null,
          },
        ],
      }),
    );

    const next = buildEvalResults(
      [{ suiteKey: "invoice", raw: makeResults([makeRow()]) }],
      prev,
      ENV_GH,
    );

    expect(Object.keys(next)).toEqual(["schemaVersion", "suites"]);
    expect(next.schemaVersion).toBe(1);
    expect(next.suites.map((s: { feature: string }) => s.feature)).toEqual([
      "invoice-exception-resolver",
      "research-summarize",
    ]);
    for (const suite of next.suites) {
      expect(Object.keys(suite)).toEqual(SUITE_KEYS);
    }
    expect(JSON.stringify(next)).not.toContain("SHOULD_BE_DROPPED");
    expect(JSON.stringify(next)).not.toContain("PROMPT_LEAK_MARKER");
    expect(JSON.stringify(next)).not.toContain("OUTPUT_LEAK_MARKER");
    expect(JSON.stringify(next)).not.toContain("VAR_LEAK_MARKER");
  });

  it("does not replace a newer entry with a stale input", () => {
    const prev = {
      schemaVersion: 1,
      suites: [
        {
          name: "Invoice Exception Resolver",
          feature: "invoice-exception-resolver",
          ranAt: "2027-01-08T06:17:00.000Z",
          finished: true,
          cases: 10,
          passed: 9,
          score: 0.9,
          threshold: 0.85,
          costUsd: 0.05,
          runUrl: "https://github.com/octo/app-one/actions/runs/200",
        },
      ],
    };
    const stale = summariseSuite(
      "invoice",
      makeResults([makeRow({ success: false })], { timestamp: "2027-01-01T06:17:00.000Z" }),
      ENV_GH,
    );

    const merged = mergeSuites(prev, [stale]);

    expect(merged).toHaveLength(1);
    expect(merged[0].ranAt).toBe("2027-01-08T06:17:00.000Z");
    expect(merged[0].score).toBe(0.9);
  });

  it("rejects unknown base names and corrupt previous files without leaking paths", () => {
    expect(suiteKeyFromFilename("/tmp/secret-dir/invoice.json")).toBe("invoice");
    expect(suiteKeyFromFilename("/tmp/secret-dir/research.json")).toBe("research");
    expect(suiteKeyFromFilename("/tmp/secret-dir/cve.json")).toBe("cve");
    expect(() => suiteKeyFromFilename("/tmp/secret-project-123/other.json")).toThrow();
    expect(() => suiteKeyFromFilename("/tmp/secret-project-123/other.json")).not.toThrow(/secret-project-123|other\.json/);

    expect(() => parsePrevious("{bad json")).toThrow();
    expect(() => parsePrevious(JSON.stringify({ schemaVersion: 2, suites: [] }))).toThrow();
  });

  it("runs as a CLI: supports missing previous file, rejects bad previous file and unknown input", () => {
    const dir = makeTmp();
    const invoicePath = join(dir, "invoice.json");
    const prevPath = join(dir, "missing-prev.json");
    const outPath = join(dir, "evals.json");
    writeFileSync(invoicePath, JSON.stringify(makeResults([makeRow()])));

    execFileSync(process.execPath, [SCRIPT, invoicePath, "--previous", prevPath, "--out", outPath], {
      env: { ...process.env, ...ENV_GH },
      encoding: "utf8",
    });

    const written = JSON.parse(readFileSync(outPath, "utf8"));
    expect(Object.keys(written)).toEqual(["schemaVersion", "suites"]);
    expect(written.schemaVersion).toBe(1);
    expect(written.suites).toHaveLength(1);
    expect(Object.keys(written.suites[0])).toEqual(SUITE_KEYS);
    expect(JSON.stringify(written)).not.toContain("PROMPT_LEAK_MARKER");
    expect(JSON.stringify(written)).not.toContain("OUTPUT_LEAK_MARKER");
    expect(JSON.stringify(written)).not.toContain("VAR_LEAK_MARKER");
    expect(JSON.stringify(written)).not.toContain(dir);

    const badPrev = join(dir, "bad-prev.json");
    writeFileSync(badPrev, "not json at all");
    expect(() =>
      execFileSync(process.execPath, [SCRIPT, invoicePath, "--previous", badPrev, "--out", outPath], {
        stdio: "pipe",
      }),
    ).toThrow();

    const unknownPath = join(dir, "private-name.json");
    writeFileSync(unknownPath, JSON.stringify(makeResults([makeRow()])));
    let stderr = "";
    try {
      execFileSync(process.execPath, [SCRIPT, unknownPath, "--previous", prevPath, "--out", outPath], {
        stdio: "pipe",
        encoding: "utf8",
      });
    } catch (err) {
      stderr = (err as { stderr?: string }).stderr ?? "";
    }
    expect(stderr).not.toBe("");
    expect(stderr).not.toContain(dir);
    expect(stderr).not.toContain("private-name.json");
  });
});
