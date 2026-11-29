import { describe, expect, it } from "vitest";
import { buildJob, jobName, MARKER, parseRunInput, runTests, type RunnerOptions } from "../dist/index.js";
import { fakeK8s } from "./fake-k8s.js";

const input = { repo: "acme/cve-fleet", sha: "c".repeat(40), service: "svc-auth", caseId: "cve-svc-auth-jsonwebtoken", attempt: "baseline" };
const opts: RunnerOptions = { image: "sandbox:1", namespace: "sandbox", limits: { cpu: "1", memory: "2Gi", installTimeoutSec: 300, testTimeoutSec: 600 }, pollMs: 5, deadlineMs: 2_000 };
const marker = (r: Record<string, unknown>) => `${MARKER} ${JSON.stringify({ phase: "done", exitCode: 0, lockfileDiff: "", report: "# tests 4\n# fail 0\n", ...r })}\n`;

describe("runTests", () => {
  it("gives up at the deadline and deletes a Job that never starts", async () => {
    const k8s = fakeK8s({ podPhase: "Pending", waitingReason: "ImagePullBackOff" });
    const r = await runTests(k8s, input, { ...opts, deadlineMs: 50 });
    expect(r).toMatchObject({ passed: false, phase: "fetch", exitCode: null, error: expect.stringContaining("did not start") });
    expect(r.error).toContain("ImagePullBackOff");
    expect(k8s.deleted).toContain(jobName(input));
  });

  it("gives up at the deadline when the Job never gets a pod (quota exhausted)", async () => {
    const k8s = fakeK8s({});
    const r = await runTests(k8s, input, { ...opts, deadlineMs: 50 });
    expect(r).toMatchObject({ passed: false, error: expect.stringMatching(/did not start.*no pod/) });
    expect(k8s.deleted).toEqual([jobName(input)]);
  });

  it("gives up at the deadline when a started Job does not finish", async () => {
    const k8s = fakeK8s({ podPhase: "Running" });
    const r = await runTests(k8s, input, { ...opts, deadlineMs: 50 });
    expect(r).toMatchObject({ passed: false, error: expect.stringContaining("did not finish") });
    expect(k8s.deleted).toEqual([jobName(input)]);
  });

  it("runs a Job to completion, reads both logs and deletes the Job", async () => {
    const k8s = fakeK8s({ podPhase: "Succeeded", prepareLog: "installed\n", testLog: `ok\n${marker({ lockfileDiff: "d" })}` });
    const r = await runTests(k8s, input, opts);
    expect(r).toMatchObject({ passed: true, phase: "done", exitCode: 0, lockfileDiff: "d", summary: { total: 4, failed: 0 }, log: "installed\nok\n" });
    expect(r.error).toBeUndefined();
    expect(r.durationMs).toBeGreaterThanOrEqual(0);
    expect(k8s.created).toHaveLength(1);
    expect(k8s.created[0]!.metadata!.namespace).toBe("sandbox");
    expect(k8s.logReads).toEqual([`${jobName(input)}-abcde/prepare`, `${jobName(input)}-abcde/test`]);
    expect(k8s.deleted).toEqual([jobName(input)]);
  });

  it("reports failing tests as not passed, at phase test", async () => {
    const k8s = fakeK8s({ podPhase: "Failed", testExitCode: 1, testLog: marker({ phase: "test", exitCode: 1, report: "not ok 1 - a\n  ---\n  error: 'boom'\n  ...\n# tests 1\n# fail 1\n" }) });
    const r = await runTests(k8s, input, opts);
    expect(r).toMatchObject({ passed: false, phase: "test", exitCode: 1, summary: { total: 1, failed: 1, failures: [{ name: "a", message: "boom" }] } });
  });

  it("does not trust a passing marker when the test container exited non-zero", async () => {
    const k8s = fakeK8s({ podPhase: "Failed", testExitCode: 1, testLog: marker({}) });
    expect((await runTests(k8s, input, opts)).passed).toBe(false);
  });

  it("explains a Job stopped by its active deadline", async () => {
    const k8s = fakeK8s({ podPhase: "Failed", testExitCode: 137, jobCondition: { type: "Failed", reason: "DeadlineExceeded" }, testLog: "still running\n" });
    const r = await runTests(k8s, input, opts);
    expect(r).toMatchObject({ passed: false, error: expect.stringContaining("active deadline") });
  });

  it("reuses an existing Job of the same name instead of creating a second", async () => {
    const existing = buildJob({ ...parseRunInput(input), ...opts });
    const k8s = fakeK8s({ existing: [existing], podPhase: "Succeeded", testLog: marker({}) });
    const r = await runTests(k8s, input, opts);
    expect(r.passed).toBe(true);
    expect(k8s.created).toHaveLength(0);
    expect(k8s.deleted).toEqual([jobName(input)]);
  });

  it("replaces a leftover Job of the same name that was built from different input", async () => {
    const stale = buildJob({ ...parseRunInput({ ...input, sha: "d".repeat(40) }), ...opts });
    const k8s = fakeK8s({ existing: [stale], podPhase: "Succeeded", testLog: marker({}) });
    const r = await runTests(k8s, input, opts);
    expect(r.passed).toBe(true);
    expect(k8s.created).toHaveLength(1);
    expect(k8s.created[0]!.metadata!.annotations!["sandbox.agents/input"]).not.toBe(stale.metadata!.annotations!["sandbox.agents/input"]);
    expect(k8s.deleted).toEqual([jobName(input), jobName(input)]);
  });

  it("keeps polling through a transient API error", async () => {
    const k8s = fakeK8s({ podPhase: "Succeeded", testLog: marker({}), readFailures: 2 });
    expect((await runTests(k8s, input, opts)).passed).toBe(true);
  });

  it("refuses a patch the diff policy refuses, before creating anything", async () => {
    const k8s = fakeK8s({ podPhase: "Succeeded" });
    const patch = "--- a/svc-auth/test/t.test.ts\n+++ b/svc-auth/test/t.test.ts\n@@ -1 +1 @@\n-a\n+b\n";
    await expect(runTests(k8s, { ...input, patch }, opts)).rejects.toThrow(/touches a test file/);
    expect(k8s.created).toHaveLength(0);
  });

  it("refuses invalid input before creating anything", async () => {
    const k8s = fakeK8s({ podPhase: "Succeeded" });
    await expect(runTests(k8s, { ...input, sha: "$(id)" }, opts)).rejects.toThrow();
    expect(k8s.created).toHaveLength(0);
  });
});
