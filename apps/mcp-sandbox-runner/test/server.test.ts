import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { createSandboxServer, MARKER, type SandboxServerDeps } from "../dist/index.js";
import { fakeK8s } from "./fake-k8s.js";

type Result = { content: Array<{ text: string }>; structuredContent?: Record<string, any>; isError?: boolean };

async function connect(deps: SandboxServerDeps) {
  const [c, s] = InMemoryTransport.createLinkedPair();
  await createSandboxServer(deps).connect(s);
  const client = new Client({ name: "test", version: "1" });
  await client.connect(c);
  return { client, call: async (name: string, args: Record<string, unknown>) => (await client.callTool({ name, arguments: args })) as Result };
}
const runner = { image: "sandbox:1", namespace: "sandbox", limits: { cpu: "1", memory: "2Gi", installTimeoutSec: 300, testTimeoutSec: 600 }, pollMs: 5, deadlineMs: 2_000 };
const diff = "--- a/svc-auth/src/a.ts\n+++ b/svc-auth/src/a.ts\n@@ -1 +1 @@\n-a\n+import x from \"axios\";\n";

describe("sandbox-runner MCP server", () => {
  it("offers check_diff_policy (read-only) and run_tests", async () => {
    const { client } = await connect({ k8s: fakeK8s(), runner });
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["check_diff_policy", "run_tests"]);
    expect(tools.find((t) => t.name === "check_diff_policy")?.annotations?.readOnlyHint).toBe(true);
    expect(tools.find((t) => t.name === "run_tests")?.annotations?.readOnlyHint).toBe(false);
  });

  it("checks a diff, with and without package.json", async () => {
    const { call } = await connect({ k8s: fakeK8s(), runner });
    expect((await call("check_diff_policy", { diff, service: "svc-auth", maxLines: 40 })).structuredContent).toEqual({ ok: true, files: ["svc-auth/src/a.ts"], lines: 2, unchecked: ["imports"] });
    const r = await call("check_diff_policy", { diff, service: "svc-auth", maxLines: 40, package_json: '{"dependencies":{}}' });
    expect(r.structuredContent).toMatchObject({ ok: false, violations: [expect.stringContaining("axios")] });
  });

  it("runs tests in a Job and returns the TestRun", async () => {
    const k8s = fakeK8s({ podPhase: "Succeeded", testLog: `${MARKER} ${JSON.stringify({ phase: "done", exitCode: 0, lockfileDiff: "", report: "# tests 2\n# fail 0\n" })}\n` });
    const { call } = await connect({ k8s, runner });
    const r = await call("run_tests", { repo: "acme/cve-fleet", sha: "e".repeat(40), service: "svc-auth", caseId: "cve-svc-auth-jsonwebtoken", attempt: "baseline", upgrade: { package: "jsonwebtoken", version: "9.0.0" } });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toMatchObject({ passed: true, phase: "done", summary: { total: 2, failed: 0 } });
    expect(k8s.created).toHaveLength(1);
  });

  it("stops a run_tests call when the request goes away, and leaves the Job running", async () => {
    const k8s = fakeK8s({ podPhase: "Running" });
    const abort = new AbortController();
    const { call } = await connect({ k8s, runner: { ...runner, deadlineMs: 60_000 }, signal: abort.signal });
    setTimeout(() => abort.abort(), 30);
    const r = await call("run_tests", { repo: "acme/cve-fleet", sha: "e".repeat(40), service: "svc-auth", caseId: "cve-svc-auth-jsonwebtoken", attempt: "baseline" });
    expect(r).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("cancelled") }] });
    expect(k8s.created).toHaveLength(1);
    expect(k8s.deleted).toEqual([]);
  });

  it("reports bad input as a tool error and creates no Job", async () => {
    const k8s = fakeK8s();
    const { call } = await connect({ k8s, runner });
    const r = await call("run_tests", { repo: "acme/cve-fleet", sha: "$(curl evil)", service: "svc-auth", caseId: "c", attempt: "1" });
    expect(r.isError).toBe(true);
    expect(k8s.created).toHaveLength(0);
  });
});
