// Runs one sandbox Job to the end: create it (or pick up the one an earlier try of the same
// activity created), poll until it completes, fails or runs out of time, read both containers'
// logs, and delete it. A Job that never gets a running pod (quota exhausted, image pull failure)
// is given up on at the deadline with a clear error, and deleted.
import type { V1Job, V1Pod } from "@kubernetes/client-node";
import { buildJob, jobName, parseRunInput, type JobSettings, type RunInput } from "./job.js";
import { parseResult, type TestRun } from "./result.js";
import { checkDiffPolicy } from "./policy.js";

/** The few Kubernetes calls the runner makes, so tests can use a fake. */
export interface SandboxK8s {
  /** "exists" when a Job of that name is already there. */
  createJob(namespace: string, job: V1Job): Promise<"created" | "exists">;
  /** null when there is no such Job. */
  readJob(namespace: string, name: string): Promise<V1Job | null>;
  listPods(namespace: string, jobName: string): Promise<V1Pod[]>;
  /** Empty when the container never ran. */
  readLog(namespace: string, pod: string, container: string): Promise<Buffer>;
  /** Deletes with propagationPolicy Background; no error when the Job is already gone. */
  deleteJob(namespace: string, name: string): Promise<void>;
}

export interface RunnerOptions extends JobSettings {
  namespace: string;
  /** Give up after this long. Default: the Job's activeDeadlineSeconds plus two minutes. */
  deadlineMs?: number;
  /** Default 2 s. */
  pollMs?: number;
  log?: (msg: string, fields?: Record<string, unknown>) => void;
}

/** A patch run_tests applies still has to pass the path rules; the line limit is check_diff_policy's job. */
const PATCH_LINE_CEILING = 10_000;
const INPUT_ANNOTATION = "sandbox.agents/input";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));

function finished(job: V1Job): { type: "Complete" | "Failed"; reason?: string } | null {
  for (const c of job.status?.conditions ?? []) {
    if ((c.type === "Complete" || c.type === "Failed") && c.status === "True") return { type: c.type, ...(c.reason ? { reason: c.reason } : {}) };
  }
  if ((job.status?.succeeded ?? 0) > 0) return { type: "Complete" };
  if ((job.status?.failed ?? 0) > 0) return { type: "Failed" };
  return null;
}

/** A few tries for a call made before the Job exists, where a transient API error should not fail the run. */
async function retrying<T>(fn: () => Promise<T>, pollMs: number, tries = 3): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (error) {
      if (i >= tries) throw error;
      await sleep(pollMs);
    }
  }
}

const newest = (pods: V1Pod[]) => [...pods].sort((a, b) => new Date(b.metadata?.creationTimestamp ?? 0).getTime() - new Date(a.metadata?.creationTimestamp ?? 0).getTime())[0];

/** Why a pod is still pending, from its scheduling condition and container waiting states. */
function pendingReason(pod: V1Pod): string {
  const reasons: string[] = [];
  const scheduled = pod.status?.conditions?.find((c) => c.type === "PodScheduled");
  if (scheduled?.status === "False") reasons.push(`not scheduled: ${scheduled.reason ?? "unknown"}${scheduled.message ? ` (${scheduled.message})` : ""}`);
  for (const s of [...(pod.status?.initContainerStatuses ?? []), ...(pod.status?.containerStatuses ?? [])]) {
    const w = s.state?.waiting;
    if (w?.reason && w.reason !== "PodInitializing") reasons.push(`${s.name}: ${w.reason}${w.message ? ` (${w.message})` : ""}`);
  }
  return reasons.length > 0 ? reasons.join("; ").slice(0, 1_000) : "pod Pending";
}

const failure = (start: number, error: string, extra: Partial<TestRun> = {}): TestRun => ({
  passed: false,
  phase: "fetch",
  exitCode: null,
  summary: { total: 0, failed: 0, failures: [] },
  lockfileDiff: "",
  log: "",
  durationMs: Date.now() - start,
  ...extra,
  error,
});

async function readLogs(k8s: SandboxK8s, namespace: string, pod: V1Pod | undefined): Promise<{ prepare: Buffer; test: Buffer }> {
  const name = pod?.metadata?.name;
  if (!name) return { prepare: Buffer.alloc(0), test: Buffer.alloc(0) };
  const read = (container: string) => k8s.readLog(namespace, name, container).catch(() => Buffer.alloc(0));
  return { prepare: await read("prepare"), test: await read("test") };
}

/** Validates the input, runs the Job and returns its TestRun. Throws only for invalid input or when the Job cannot be created. */
export async function runTests(k8s: SandboxK8s, raw: RunInput, opts: RunnerOptions): Promise<TestRun> {
  const input = parseRunInput(raw);
  if (input.patch !== undefined) {
    const policy = checkDiffPolicy(input.patch, input.service, PATCH_LINE_CEILING);
    if (!policy.ok) throw new Error(`the patch is refused by the diff policy: ${policy.violations.join("; ")}`);
  }
  const { namespace } = opts;
  const log = opts.log ?? (() => undefined);
  const pollMs = opts.pollMs ?? 2_000;
  const job = buildJob({ ...input, ...opts, namespace });
  const name = jobName(input);
  const digest = job.metadata!.annotations![INPUT_ANNOTATION];
  const activeDeadline = job.spec!.activeDeadlineSeconds!;
  const start = Date.now();
  const deadline = start + (opts.deadlineMs ?? (activeDeadline + 120) * 1_000);
  const waited = () => `${Math.round((Date.now() - start) / 1_000)}s`;

  // Create the Job, or reuse the one an earlier try of this activity created with the same input.
  let existing = await retrying(() => k8s.readJob(namespace, name), pollMs);
  if (existing && existing.metadata?.annotations?.[INPUT_ANNOTATION] !== digest) {
    log("replacing a leftover Job built from different input", { job: name });
    await k8s.deleteJob(namespace, name);
    while (existing && Date.now() < deadline) {
      await sleep(Math.min(pollMs, deadline - Date.now()));
      existing = await k8s.readJob(namespace, name).catch(() => existing);
    }
    if (existing) return failure(start, `a leftover Job ${name} built from different input could not be removed in time`);
  }
  if (!existing) {
    const created = await k8s.createJob(namespace, job);
    log(created === "created" ? "created sandbox Job" : "sandbox Job already exists; reusing it", { job: name });
  } else {
    log("reusing sandbox Job", { job: name });
  }

  try {
    let done: ReturnType<typeof finished> = null;
    let vanished = false;
    while (!done) {
      try {
        const current = await k8s.readJob(namespace, name);
        if (!current) {
          vanished = true;
          break;
        }
        done = finished(current);
        if (done) break;
      } catch (error) {
        log("reading the sandbox Job failed; retrying", { job: name, error: String(error) });
      }
      if (Date.now() >= deadline) break;
      await sleep(Math.min(pollMs, deadline - Date.now()));
    }

    const pod = newest(await k8s.listPods(namespace, name).catch(() => []));
    if (vanished) return failure(start, `the sandbox Job ${name} disappeared before its result was read`);

    if (!done) {
      if (!pod) return failure(start, `the sandbox Job did not start within ${waited()}: no pod was created (namespace quota exhausted, or pod creation refused)`);
      if ((pod.status?.phase ?? "Pending") === "Pending") return failure(start, `the sandbox Job did not start within ${waited()}: ${pendingReason(pod)}`);
      const logs = await readLogs(k8s, namespace, pod);
      const partial = parseResult(logs.test, logs.prepare);
      return failure(start, `the sandbox Job did not finish within ${waited()}`, { log: partial.log });
    }

    const logs = await readLogs(k8s, namespace, pod);
    const result = parseResult(logs.test, logs.prepare);
    result.durationMs = Date.now() - start;
    if (!pod) return { ...result, passed: false, error: `the sandbox Job ${done.type === "Failed" ? "failed" : "finished"} without a pod (${done.reason ?? "no reason given"})` };

    // The marker comes from the sandbox's own script, but check it against what Kubernetes saw.
    const testExit = pod.status?.containerStatuses?.find((s) => s.name === "test")?.state?.terminated?.exitCode;
    if (result.passed && testExit !== 0) {
      result.passed = false;
      result.error = `the test container exited with ${testExit ?? "no exit code"}`;
    }
    if (done.reason === "DeadlineExceeded") {
      result.passed = false;
      result.error = `the sandbox Job hit its active deadline of ${activeDeadline}s${result.error ? `; ${result.error}` : ""}`;
    }
    return result;
  } finally {
    await k8s.deleteJob(namespace, name).catch((error: unknown) => log("deleting the sandbox Job failed; its TTL will remove it", { job: name, error: String(error) }));
  }
}
