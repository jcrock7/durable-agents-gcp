import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { connectHttp, McpToolbox } from "@agents/agent-kit";
import { Agent, fetch as undiciFetch } from "undici";
import { afterEach, describe, expect, it } from "vitest";
import { createSandboxHttpServer, type RunnerOptions } from "../dist/index.js";
import { fakeK8s } from "./fake-k8s.js";

// undici gives up on a response after headersTimeout without headers, or bodyTimeout without body
// data (300 s each by default; global fetch has no way to change them). Shortened here to 1 s (undici's timer resolution is about a second).
const SHORT = 1_000;
const dispatcher = new Agent({ headersTimeout: SHORT, bodyTimeout: SHORT });
const shortFetch = ((input: string | URL | Request, init?: RequestInit) => undiciFetch(input as string, { ...(init as object), dispatcher })) as unknown as typeof fetch;

// A Job whose pod keeps running: the runner gives up after deadlineMs (3.5 s, over three times SHORT) and returns a TestRun.
const runner: RunnerOptions = { image: "sandbox:1", namespace: "sandbox", limits: { cpu: "1", memory: "2Gi", installTimeoutSec: 300, testTimeoutSec: 600 }, pollMs: 20, deadlineMs: 3_500, progressMs: 200 };
const args = { repo: "acme/cve-fleet", sha: "e".repeat(40), service: "svc-auth", caseId: "cve-svc-auth-jsonwebtoken", attempt: "baseline" };

let http: Server | undefined;
afterEach(async () => {
  await new Promise((resolve) => (http ? http.close(resolve) : resolve(undefined)));
  http = undefined;
});

async function listen(jsonResponse?: boolean): Promise<string> {
  http = createSandboxHttpServer({ k8s: fakeK8s({ podPhase: "Running" }), runner }, { ...(jsonResponse ? { jsonResponse } : {}) });
  await new Promise<void>((resolve) => http!.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(http!.address() as AddressInfo).port}/mcp`;
}

const toolbox = (url: string) =>
  new McpToolbox({ policy: { allow: ["sandbox-runner:run_tests"] }, connect: (server) => connectHttp(server, url, { fetch: shortFetch }) });

describe("run_tests over HTTP", { timeout: 20_000 }, () => {
  it("outlives the client's headers and body timeouts: SSE headers at once, then progress", async () => {
    const box = toolbox(await listen());
    const started = Date.now();
    const result = await box.call("sandbox-runner:run_tests", args, "workflow", { timeoutMs: 2 * SHORT });
    await box.close();
    expect(Date.now() - started).toBeGreaterThan(3 * SHORT);
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ passed: false, error: expect.stringContaining("did not finish") });
  });

  it("a JSON response, with no headers until the end, fails the same call", async () => {
    const box = toolbox(await listen(true));
    await expect(box.call("sandbox-runner:run_tests", args, "workflow", { timeoutMs: 10 * SHORT })).rejects.toThrow();
    await box.close();
  });
});
