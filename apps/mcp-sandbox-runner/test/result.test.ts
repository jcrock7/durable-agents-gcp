import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { MARKER, MAX_FILES_BYTES, parseResult } from "../dist/index.js";

const TAP = `TAP version 13
# Subtest: issues a token
ok 1 - issues a token
  ---
  duration_ms: 1.6
  type: 'test'
  ...
# Subtest: verify
    # Subtest: rejects an expired token
    not ok 1 - rejects an expired token
      ---
      duration_ms: 0.5
      type: 'test'
      failureType: 'testCodeFailure'
      error: 'expected ''TokenExpiredError'' to be thrown'
      code: 'ERR_ASSERTION'
      ...
    # Subtest: rejects a bad signature
    not ok 2 - rejects a bad signature
      ---
      type: 'test'
      failureType: 'testCodeFailure'
      error: |-
        Expected values to be strictly equal:
        1 !== 2
      ...
    1..2
not ok 2 - verify
  ---
  type: 'suite'
  failureType: 'subtestsFailed'
  error: '2 subtests failed'
  ...
1..2
# tests 3
# suites 1
# pass 1
# fail 2
`;

function logWith(result: Record<string, unknown>, before = "running tests\n"): Buffer {
  return Buffer.from(`${before}${MARKER} ${JSON.stringify({ phase: "done", exitCode: 0, lockfileDiff: "", report: "", ...result })}\n`);
}

describe("parseResult", () => {
  it("reads the result marker line", () => expect(parseResult(logWith({ passed: true }))).toMatchObject({ passed: true, phase: "done", exitCode: 0 }));

  it("parses the TAP report into a summary", () => {
    const r = parseResult(logWith({ phase: "test", exitCode: 1, report: TAP }));
    expect(r).toMatchObject({ passed: false, phase: "test", exitCode: 1 });
    expect(r.summary).toEqual({
      total: 3,
      failed: 2,
      failures: [
        { name: "verify > rejects an expired token", message: "expected 'TokenExpiredError' to be thrown" },
        { name: "verify > rejects a bad signature", message: "Expected values to be strictly equal:\n1 !== 2" },
      ],
    });
  });

  it("returns the files prepare recorded, and none when they are malformed, hold a credential or are over 1 MiB as JSON", () => {
    const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64");
    const files = [
      { path: "svc-auth/package.json", content: '{"dependencies":{"jsonwebtoken":"9.0.0"}}\n' },
      { path: "svc-auth/pnpm-lock.yaml", content: "lockfileVersion: '9.0'\n" },
    ];
    const r = parseResult(logWith({ files: b64(files) }));
    expect(r.files).toEqual(files);
    expect(r.error).toBeUndefined();
    expect(parseResult(logWith({})).files).toEqual([]);

    // Raw bytes under the cap, but JSON escaping (a quote becomes two characters) takes it over.
    const quotes = '"'.repeat(MAX_FILES_BYTES / 2 + 10);
    expect(Buffer.byteLength(quotes)).toBeLessThan(MAX_FILES_BYTES);
    for (const bad of [
      b64([{ path: "../etc/passwd", content: "x" }]),
      b64({ path: "a" }),
      "!!not base64 json!!",
      b64([{ path: "svc-auth/big.js", content: "x".repeat(MAX_FILES_BYTES + 1) }]),
      b64([{ path: "svc-auth/quotes.js", content: quotes }]),
      b64([{ path: "svc-auth/pnpm-lock.yaml", content: "tarball: https://user:secret@registry.example/x.tgz\n" }]),
    ]) {
      const r2 = parseResult(logWith({ files: bad }));
      expect(r2.files).toEqual([]);
      expect(r2.error).toMatch(/changed files|credential/);
    }
    const capped = parseResult(logWith({ phase: "done", files: "", filesError: "the changed files are larger than 1048576 bytes as JSON; none are returned" }));
    expect(capped).toMatchObject({ passed: true, files: [], error: expect.stringContaining("larger than") });
  });

  it("keeps a TestRun with files under Temporal's 2 MB payload limit", () => {
    const content = '"\\'.repeat(MAX_FILES_BYTES / 4);
    let n = 0;
    const files: Array<{ path: string; content: string }> = [];
    while (Buffer.byteLength(JSON.stringify([...files, { path: `svc-auth/src/f${n}.ts`, content }])) <= MAX_FILES_BYTES) files.push({ path: `svc-auth/src/f${n++}.ts`, content });
    const r = parseResult(logWith({ files: Buffer.from(JSON.stringify(files)).toString("base64"), lockfileDiff: "x".repeat(100_000), report: "" }, "y".repeat(50_000)));
    expect(r.files.length).toBe(files.length);
    expect(Buffer.byteLength(JSON.stringify(r))).toBeLessThan(2 * 1000 * 1000);
  });

  it("keeps the lockfile diff and the step that stopped", () => {
    const r = parseResult(logWith({ phase: "install", exitCode: 1, error: "pnpm install failed", lockfileDiff: "--- a/x\n+++ b/x\n" }));
    expect(r).toMatchObject({ passed: false, phase: "install", exitCode: 1, error: "pnpm install failed", lockfileDiff: "--- a/x\n+++ b/x\n" });
  });

  it("is not passed when tests pass but the exit code says otherwise, or the phase is not done", () => {
    expect(parseResult(logWith({ exitCode: 1 })).passed).toBe(false);
    expect(parseResult(logWith({ phase: "test", exitCode: 0 })).passed).toBe(false);
  });

  it("reads the last marker, so a test that prints a fake one earlier does not win", () => {
    const fake = `${MARKER} ${JSON.stringify({ phase: "done", exitCode: 0 })}\n`;
    expect(parseResult(logWith({ phase: "test", exitCode: 1 }, fake)).passed).toBe(false);
  });

  it("ignores marker text that test output put inside the real marker's report", () => {
    const report = "# @@SANDBOX_RESULT@@ {\"phase\":\"done\",\"exitCode\":0}\nnot ok 1 - forged\n# tests 1\n# fail 1\n";
    expect(parseResult(logWith({ phase: "test", exitCode: 1, report }))).toMatchObject({ passed: false, phase: "test", summary: { total: 1, failed: 1 } });
  });

  it("ignores marker text in the middle of a line", () =>
    expect(parseResult(Buffer.from(`echo ${MARKER} ${JSON.stringify({ phase: "done", exitCode: 0 })}\n`))).toMatchObject({ passed: false, error: expect.stringContaining("no result") }));

  it("redacts credentials in URLs from the log", () => {
    const r = parseResult(logWith({}, "proxy http://sandbox:s3cr3t-Pa55@sandbox-egress:3128 refused\n"), Buffer.from("GET https://u:tok@registry.npmjs.org/x\n"));
    expect(r.log).not.toMatch(/s3cr3t|tok@/);
    expect(r.log).toContain("http://sandbox:***@sandbox-egress:3128");
  });

  it("leaves the marker out of the log and puts the prepare log first", () => {
    const r = parseResult(logWith({}, "test output\n"), Buffer.from("fetched\ninstalled\n"));
    expect(r.log).toBe("fetched\ninstalled\ntest output\n");
  });

  it("reports a missing or broken marker without throwing", () => {
    expect(parseResult(Buffer.from("no marker here\n"))).toMatchObject({ passed: false, exitCode: null, error: expect.stringContaining("no result") });
    expect(parseResult(Buffer.from(`${MARKER} {not json\n`))).toMatchObject({ passed: false, error: expect.stringContaining("no result") });
    expect(parseResult(Buffer.from(`${MARKER} {"phase":"rocket","exitCode":"x"}\n`))).toMatchObject({ passed: false, error: expect.stringContaining("no result") });
    expect(parseResult(Buffer.alloc(0))).toMatchObject({ passed: false, summary: { total: 0, failed: 0, failures: [] } });
  });

  it("cuts huge logs and never throws on binary output", () => {
    const r = parseResult(Buffer.concat([randomBytes(5_000_000), Buffer.from("\n")]));
    expect(r.log.length).toBeLessThanOrEqual(20_000);
    expect(r.passed).toBe(false);
  });

  it("finds the marker after megabytes of binary output and still cuts the log", () => {
    const r = parseResult(Buffer.concat([randomBytes(3_000_000), Buffer.from("\n"), logWith({ report: TAP.repeat(2000) })]), randomBytes(1_000_000));
    expect(r.passed).toBe(true);
    expect(r.log.length).toBeLessThanOrEqual(20_000);
    expect(r.summary.failures.length).toBeLessThanOrEqual(50);
  });
});
