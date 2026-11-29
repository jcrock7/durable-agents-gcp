import type { V1Job, V1Pod } from "@kubernetes/client-node";
import type { SandboxK8s } from "../dist/index.js";

export interface FakeOptions {
  /** Phase of the Job's pod; undefined means the Job never gets a pod (quota exhausted). */
  podPhase?: "Pending" | "Running" | "Succeeded" | "Failed";
  waitingReason?: string;
  /** The Job's terminal condition; derived from podPhase when left out. */
  jobCondition?: { type: "Complete" | "Failed"; reason?: string };
  prepareLog?: string | Buffer;
  testLog?: string | Buffer;
  testExitCode?: number;
  /** Jobs already in the namespace. */
  existing?: V1Job[];
  /** readJob throws this many times after its first call (the runner's check for an existing Job). */
  readFailures?: number;
}

export type FakeK8s = SandboxK8s & { created: V1Job[]; deleted: string[]; logReads: string[] };

export function fakeK8s(o: FakeOptions = {}): FakeK8s {
  const jobs = new Map<string, V1Job>((o.existing ?? []).map((j) => [j.metadata!.name!, j]));
  let readFailures = o.readFailures ?? 0;
  let reads = 0;
  const condition = o.jobCondition ?? (o.podPhase === "Succeeded" ? { type: "Complete" as const } : o.podPhase === "Failed" ? { type: "Failed" as const, reason: "BackoffLimitExceeded" } : undefined);
  const fake: FakeK8s = {
    created: [],
    deleted: [],
    logReads: [],
    async createJob(namespace, job) {
      if (namespace !== "sandbox") throw new Error(`unexpected namespace ${namespace}`);
      const name = job.metadata!.name!;
      if (jobs.has(name)) return "exists";
      fake.created.push(job);
      jobs.set(name, job);
      return "created";
    },
    async readJob(_ns, name) {
      if (reads++ > 0 && readFailures > 0) {
        readFailures--;
        throw new Error("connection reset");
      }
      const job = jobs.get(name);
      if (!job) return null;
      return { ...job, status: condition ? { conditions: [{ type: condition.type, status: "True", reason: condition.reason }] } : { active: 1 } };
    },
    async listPods(_ns, jobName) {
      if (!jobs.has(jobName) || o.podPhase === undefined) return [];
      const terminated = o.podPhase === "Succeeded" || o.podPhase === "Failed";
      const pod: V1Pod = {
        metadata: { name: `${jobName}-abcde`, creationTimestamp: new Date() },
        status: {
          phase: o.podPhase,
          containerStatuses: [
            {
              name: "test",
              image: "sandbox:1",
              imageID: "",
              ready: false,
              restartCount: 0,
              state: terminated ? { terminated: { exitCode: o.testExitCode ?? 0 } } : { waiting: { reason: o.waitingReason ?? "PodInitializing" } },
            },
          ],
        },
      };
      return [pod];
    },
    async readLog(_ns, pod, container) {
      fake.logReads.push(`${pod}/${container}`);
      const log = container === "prepare" ? o.prepareLog : o.testLog;
      return Buffer.isBuffer(log) ? log : Buffer.from(log ?? "");
    },
    async deleteJob(_ns, name) {
      fake.deleted.push(name);
      jobs.delete(name);
    },
  };
  return fake;
}
