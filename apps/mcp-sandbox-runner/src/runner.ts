// Runs one sandbox Job to the end: create it (or attach to the one an earlier try of the same
// activity created), poll until it completes, fails or runs out of time, and read both containers'
// logs. A finished Job is left for its TTL, so a second caller attached to the same Job (an
// activity retry after a client-side timeout) still reads the result. Only a Job the runner gives
// up on is deleted: one that never gets a running pod (quota exhausted, image pull failure,
// unschedulable), which fails fast on a reason that won't clear, or one still running at the deadline.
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
  /** The pods of the Job with this uid (label batch.kubernetes.io/controller-uid), so a recreated Job never sees an old one's pods. */
  listPods(namespace: string, controllerUid: string): Promise<V1Pod[]>;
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
  /** Stops waiting (the Job is left running for a retry to attach to). */
  signal?: AbortSignal;
  /**
   * Called every `progressMs` while the run is in flight, so the server can send MCP progress
   * notifications: they keep the client's request alive (its timeout restarts on progress).
   */
  onProgress?: (elapsedMs: number) => void;
  /** Default 30 s. */
  progressMs?: number;
  log?: (msg: string, fields?: Record<string, unknown>) => void;
}

/** A patch run_tests applies still has to pass the path rules; the line limit is check_diff_policy's job. */
const PATCH_LINE_CEILING = 10_000;
const INPUT_ANNOTATION = "sandbox.agents/input";
/** Waiting reasons that will not clear by themselves: give up at once instead of at the deadline. */
const STUCK_WAITING = new Set(["ImagePullBackOff", "InvalidImageName", "ErrImageNeverPull", "CreateContainerConfigError"]);
/** A pull error can be a registry hiccup the kubelet's next try gets past: stuck only when two polls in a row show it. */
const PULL_ERROR = "ErrImagePull";

class Cancelled extends Error {
  constructor() {
    super("the run_tests request was cancelled; the sandbox Job is left running for a retry to pick up");
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Cancelled());
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Cancelled());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, Math.max(0, ms));
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function finished(job: V1Job): { type: "Complete" | "Failed"; reason?: string } | null {
  for (const c of job.status?.conditions ?? []) {
    if ((c.type === "Complete" || c.type === "Failed") && c.status === "True") return { type: c.type, ...(c.reason ? { reason: c.reason } : {}) };
  }
  if ((job.status?.succeeded ?? 0) > 0) return { type: "Complete" };
  if ((job.status?.failed ?? 0) > 0) return { type: "Failed" };
  return null;
}

/** A few tries for a call where a transient API error should not fail the run. */
async function retrying<T>(fn: () => Promise<T>, pollMs: number, signal?: AbortSignal, tries = 3): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (error) {
      if (i >= tries) throw error;
      await sleep(pollMs, signal);
    }
  }
}

const newest = (pods: V1Pod[]) => [...pods].sort((a, b) => new Date(b.metadata?.creationTimestamp ?? 0).getTime() - new Date(a.metadata?.creationTimestamp ?? 0).getTime())[0];
const isPending = (pod: V1Pod) => (pod.status?.phase ?? "Pending") === "Pending";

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

const waitingReasons = (pod: V1Pod) => [...(pod.status?.initContainerStatuses ?? []), ...(pod.status?.containerStatuses ?? [])].map((s) => s.state?.waiting?.reason ?? "");

/** True when the pod is waiting on an image pull error. */
const pullFailing = (pod: V1Pod) => waitingReasons(pod).includes(PULL_ERROR);

/**
 * True when a pending pod will not start without someone changing something. `pullFailedBefore`:
 * the previous poll saw ErrImagePull too, so it is not a one-off.
 */
function stuck(pod: V1Pod, pullFailedBefore: boolean): boolean {
  const scheduled = pod.status?.conditions?.find((c) => c.type === "PodScheduled");
  if (scheduled?.status === "False" && scheduled.reason === "Unschedulable") return true;
  if (pullFailedBefore && pullFailing(pod)) return true;
  return waitingReasons(pod).some((r) => STUCK_WAITING.has(r));
}

const NO_POD = "no pod was created (namespace quota exhausted, or pod creation refused)";

const failure = (start: number, error: string, extra: Partial<TestRun> = {}): TestRun => ({
  passed: false,
  phase: "fetch",
  exitCode: null,
  summary: { total: 0, failed: 0, failures: [] },
  lockfileDiff: "",
  files: [],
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

/** Validates the input, runs the Job and returns its TestRun. Throws for invalid input, cancellation, or when the Job cannot be created. */
export async function runTests(k8s: SandboxK8s, raw: RunInput, opts: RunnerOptions): Promise<TestRun> {
  const { onProgress } = opts;
  if (!onProgress) return runJob(k8s, raw, opts);
  const start = Date.now();
  const timer = setInterval(() => {
    try {
      onProgress(Date.now() - start);
    } catch {
      // a progress report that fails must not stop the run
    }
  }, opts.progressMs ?? 30_000);
  try {
    return await runJob(k8s, raw, opts);
  } finally {
    clearInterval(timer);
  }
}

async function runJob(k8s: SandboxK8s, raw: RunInput, opts: RunnerOptions): Promise<TestRun> {
  const input = parseRunInput(raw);
  if (input.patch !== undefined) {
    const policy = checkDiffPolicy(input.patch, input.service, PATCH_LINE_CEILING);
    if (!policy.ok) throw new Error(`the patch is refused by the diff policy: ${policy.violations.join("; ")}`);
  }
  const { namespace, signal } = opts;
  const log = opts.log ?? (() => undefined);
  const pollMs = opts.pollMs ?? 2_000;
  const job = buildJob({ ...input, ...opts, namespace });
  const name = jobName(input);
  const digest = job.metadata!.annotations![INPUT_ANNOTATION];
  const activeDeadline = job.spec!.activeDeadlineSeconds!;
  const start = Date.now();
  const deadline = start + (opts.deadlineMs ?? (activeDeadline + 120) * 1_000);
  const waited = () => `${Math.round((Date.now() - start) / 1_000)}s`;
  const read = () => retrying(() => k8s.readJob(namespace, name), pollMs, signal);

  // Attach to this run's Job: reuse one with the same input digest, replace one built from other
  // input, else create it. Every path ends with a read, so a create that lost a race is checked too.
  let current: V1Job | null = null;
  for (let round = 0; round < 4 && !current; round++) {
    const existing = await read();
    if (!existing) {
      const created = await k8s.createJob(namespace, job);
      log(created === "created" ? "created sandbox Job" : "a sandbox Job of this name appeared; checking it", { job: name });
      continue;
    }
    if (existing.metadata?.annotations?.[INPUT_ANNOTATION] === digest) {
      current = existing;
      log("attached to sandbox Job", { job: name });
      break;
    }
    log("replacing a leftover Job built from different input", { job: name });
    await k8s.deleteJob(namespace, name);
    let gone: V1Job | null = existing;
    while (gone && Date.now() < deadline) {
      await sleep(Math.min(pollMs, deadline - Date.now()), signal);
      gone = await k8s.readJob(namespace, name).catch(() => gone);
    }
    if (gone) return failure(start, `a leftover Job ${name} built from different input could not be removed in time`);
  }
  if (!current) throw new Error(`could not create or attach to the sandbox Job ${name}`);
  let uid = current.metadata?.uid ?? "";

  // Gives up on an unfinished Job: deleted, since nothing will read it.
  const giveUp = async (error: string, extra: Partial<TestRun> = {}) => {
    await k8s.deleteJob(namespace, name).catch((e: unknown) => log("deleting the sandbox Job failed; its deadline and TTL will remove it", { job: name, error: String(e) }));
    return failure(start, error, extra);
  };
  const pods = async () => newest(uid ? await k8s.listPods(namespace, uid).catch(() => []) : []);

  let done: ReturnType<typeof finished> = finished(current);
  let pullFailedBefore = false;
  while (!done) {
    if (signal?.aborted) throw new Cancelled();
    try {
      const latest = await k8s.readJob(namespace, name);
      if (!latest) return failure(start, `the sandbox Job ${name} disappeared before its result was read`);
      uid = latest.metadata?.uid ?? uid;
      done = finished(latest);
      if (done) break;
    } catch (error) {
      log("reading the sandbox Job failed; retrying", { job: name, error: String(error) });
    }
    const pod = await pods();
    if (pod && isPending(pod) && stuck(pod, pullFailedBefore)) return giveUp(`the sandbox Job did not start within ${waited()}: ${pendingReason(pod)}`);
    pullFailedBefore = pod !== undefined && isPending(pod) && pullFailing(pod);
    if (Date.now() >= deadline) break;
    await sleep(Math.min(pollMs, deadline - Date.now()), signal);
  }

  const pod = await pods();
  if (!done) {
    if (!pod) return giveUp(`the sandbox Job did not start within ${waited()}: ${NO_POD}`);
    if (isPending(pod)) return giveUp(`the sandbox Job did not start within ${waited()}: ${pendingReason(pod)}`);
    const logs = await readLogs(k8s, namespace, pod);
    return giveUp(`the sandbox Job did not finish within ${waited()}`, { log: parseResult(logs.test, logs.prepare).log });
  }

  // Finished. The Job controller enforces activeDeadlineSeconds from Job start, Pending included,
  // so a Job that never ran ends here as DeadlineExceeded rather than at the runner's deadline.
  const stopped = done.reason === "DeadlineExceeded" ? `; the Job hit its active deadline of ${activeDeadline}s` : done.reason ? ` (${done.reason})` : "";
  if (!pod) return failure(start, `the sandbox Job did not start: ${NO_POD}${stopped}`);
  if (isPending(pod)) return failure(start, `the sandbox Job did not start: ${pendingReason(pod)}${stopped}`);

  const logs = await readLogs(k8s, namespace, pod);
  const result = parseResult(logs.test, logs.prepare);
  result.durationMs = Date.now() - start;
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
}
