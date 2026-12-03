import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { ApplicationFailure } from "@temporalio/common";
import { WorkflowFailedError, type WorkflowHandle } from "@temporalio/client";
import { TestWorkflowEnvironment } from "@temporalio/testing";
import { Worker } from "@temporalio/worker";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Activities } from "../dist/activities.js";
import { getCaseState, submitReview } from "../dist/client.js";
import type { CaseInput, CaseResult, Item, Proposal } from "../dist/index.js";

// Runs the real workflow code on Temporal's time-skipping test server, with activities mocked:
// no models, no network. A 7-day review timeout passes in milliseconds.
const workflowsPath = fileURLToPath(new URL("../dist/workflows/index.js", import.meta.url));
let env: TestWorkflowEnvironment;

beforeAll(async () => {
  env = await TestWorkflowEnvironment.createTimeSkipping();
});
afterAll(async () => {
  await env?.teardown();
});

const SMALL: Item = { id: "ITEM-0002", requester: "Avery Lee", amountCents: 12_000, category: "software", text: "Annual licence for a diagram editor." };
const LARGE: Item = { id: "ITEM-0001", requester: "Sam Ortiz", amountCents: 125_000, category: "hardware", text: "Three laptops for the design team." };

/** A tool call as the toolbox records it. */
const call = (tool: string, args: Record<string, unknown>) => ({
  id: randomUUID(), ref: `starter:${tool}`, server: "starter", tool, caller: "workflow" as const, args, outcome: "ok" as const, durationMs: 3, at: new Date().toISOString(),
});

function mockActivities(item: Item, overrides: Partial<Activities> = {}): Activities {
  return {
    readItem: vi.fn(async () => ({ item, calls: [call("get_item", { item_id: item.id })] })),
    proposeOutcome: vi.fn(async ({ revision }: { revision?: { feedback: string } }) => ({
      proposal: { outcome: "approved", rationale: revision ? `Revised: ${revision.feedback}` : "Fits the category.", citedFields: ["category"] } satisfies Proposal,
      costUsd: 0.001,
      promptVersion: "test.1",
      skillVersions: { "starter-policy": "1.0.0" },
    })),
    recordDecision: vi.fn(async (input: { caseId: string }) => ({ repeated: false, calls: [call("record_decision", { case_id: input.caseId })] })),
    ...overrides,
  } as Activities;
}

async function run(input: CaseInput, activities: Activities, during?: (handle: WorkflowHandle) => Promise<void>): Promise<CaseResult> {
  const taskQueue = `test-${randomUUID()}`;
  const worker = await Worker.create({ connection: env.nativeConnection, taskQueue, workflowsPath, activities });
  return worker.runUntil(async () => {
    const handle = await env.client.workflow.start("reviewStarterCase", { taskQueue, workflowId: randomUUID(), args: [input] });
    if (during) await during(handle);
    return (await handle.result()) as CaseResult;
  });
}

async function waitForReview(handle: WorkflowHandle, version: number): Promise<void> {
  for (let i = 0; i < 200; i++) {
    const s = await getCaseState(handle);
    if (s.stage === "awaiting_review" && s.proposal?.version === version) return;
    await sleep(50);
  }
  throw new Error(`proposal ${version} never reached review`);
}

/** The case's state once it has ended (done or failed). */
async function settled(handle: WorkflowHandle) {
  for (let i = 0; i < 200; i++) {
    const s = await getCaseState(handle);
    if (s.stage === "done" || s.stage === "failed") return s;
    await sleep(50);
  }
  throw new Error("the case never ended");
}

describe("reviewStarterCase", () => {
  it("records directly when no person is needed", async () => {
    const activities = mockActivities(SMALL);
    const result = await run({ itemId: SMALL.id }, activities);

    expect(result).toEqual({ status: "approved", itemId: SMALL.id, outcome: "approved" });
    expect(activities.recordDecision).toHaveBeenCalledTimes(1);
    expect(activities.recordDecision).toHaveBeenCalledWith(expect.objectContaining({ itemId: SMALL.id, outcome: "approved" }));
  });

  it("waits at the gate and records after approval", async () => {
    const activities = mockActivities(LARGE);
    const result = await run({ itemId: LARGE.id }, activities, async (handle) => {
      await waitForReview(handle, 1);
      const state = await getCaseState(handle);
      expect(state.route).toEqual({ needsPerson: true, reasons: ["over_amount"] });
      expect(activities.recordDecision).not.toHaveBeenCalled();
      expect(await submitReview(handle, { approved: true, reviewer: "jordan", feedback: "within the team budget" })).toEqual({ accepted: true, draftVersion: 1 });
      // The audit trail: both tool calls, in order, and the case's reference.
      let done = await getCaseState(handle);
      for (let i = 0; i < 200 && done.stage !== "done"; i++) {
        await sleep(50);
        done = await getCaseState(handle);
      }
      expect(done.ref).toBe(LARGE.id);
      expect(done.toolCalls.map((c) => c.ref)).toEqual(["starter:get_item", "starter:record_decision"]);
      // The portal reads the approver from state.reviewer.
      expect(done.reviewer).toBe("jordan");
      expect(done.decision?.by).toBe("jordan");
    });

    expect(result.status).toBe("approved");
    expect(activities.recordDecision).toHaveBeenCalledTimes(1);
    // The recorded note carries the rationale and who approved it, with their reason.
    expect(activities.recordDecision).toHaveBeenCalledWith(expect.objectContaining({ note: "Fits the category.\nApproved by jordan: within the team budget" }));
  });

  it("re-proposes with the reviewer's feedback when sent back", async () => {
    const activities = mockActivities(LARGE);
    const result = await run({ itemId: LARGE.id }, activities, async (handle) => {
      await waitForReview(handle, 1);
      await submitReview(handle, { approved: false, feedback: "cite the amount" });
      await waitForReview(handle, 2);
      const state = await getCaseState(handle);
      expect(state.proposal?.version).toBe(2);
      expect(state.proposal?.rationale).toBe("Revised: cite the amount");
      expect(state.usage).toHaveLength(2);
      await submitReview(handle, { approved: true });
    });

    expect(result.status).toBe("approved");
    expect(activities.proposeOutcome).toHaveBeenCalledTimes(2);
    expect(vi.mocked(activities.proposeOutcome).mock.calls[1]?.[0].revision?.feedback).toBe("cite the amount");
  });

  it("escalates after too many send-backs", async () => {
    const activities = mockActivities(LARGE);
    const result = await run({ itemId: LARGE.id }, activities, async (handle) => {
      for (const version of [1, 2, 3]) {
        await waitForReview(handle, version);
        await submitReview(handle, { approved: false, feedback: `try again (${version})`, reviewer: "sam" });
      }
      const done = await settled(handle);
      expect(done.reviewer).toBe("sam");
      expect(done.timeline.map((t) => [t.name, t.detail])).toContainEqual(["Escalated", "sent back 3 times"]);
    });

    expect(result.status).toBe("escalated");
    expect(activities.proposeOutcome).toHaveBeenCalledTimes(3);
    expect(activities.recordDecision).not.toHaveBeenCalled();
  });

  it("escalate ends with a person and writes nothing", async () => {
    const activities = mockActivities(LARGE);
    const result = await run({ itemId: LARGE.id }, activities, async (handle) => {
      await waitForReview(handle, 1);
      await submitReview(handle, { approved: false, escalate: { note: "needs the budget owner" }, reviewer: "kim" });
      const done = await settled(handle);
      expect(done.reviewer).toBe("kim");
      // The portal reads these exact step names (apps/api/src/decision.ts deadlineOf and decisionOf).
      const names = done.timeline.map((t) => t.name);
      expect(names).toContain("Waiting for approval");
      expect(done.timeline.map((t) => [t.name, t.detail])).toContainEqual(["Escalated by reviewer", "needs the budget owner"]);
    });

    expect(result.status).toBe("escalated");
    expect(activities.recordDecision).not.toHaveBeenCalled();
  });

  it("expires to a person after review.days", async () => {
    // No reviewer: the time-skipping server jumps over the 7-day timeout.
    const activities = mockActivities(LARGE);
    const result = await run({ itemId: LARGE.id }, activities);

    expect(result.status).toBe("expired");
    expect(activities.recordDecision).not.toHaveBeenCalled();
  });

  it("ends as blocked when the guardrail stops the proposal", async () => {
    const proposeOutcome = vi.fn(async () => {
      throw ApplicationFailure.nonRetryable("blocked", "GuardrailBlocked");
    });
    const activities = mockActivities(LARGE, { proposeOutcome } as Partial<Activities>);
    const result = await run({ itemId: LARGE.id }, activities);

    expect(result.status).toBe("blocked");
    expect(proposeOutcome).toHaveBeenCalledTimes(1);
    expect(activities.recordDecision).not.toHaveBeenCalled();
  });

  it("records the activity's own error when a step fails", async () => {
    const readItem = vi.fn(async () => {
      throw ApplicationFailure.nonRetryable("item store unavailable", "ItemStoreDown");
    });
    const activities = mockActivities(LARGE, { readItem } as Partial<Activities>);
    const error = await run({ itemId: LARGE.id }, activities, async (handle) => {
      const s = await settled(handle);
      expect(s.stage).toBe("failed");
      // Not the wrapper's "Activity task failed": the cause the activity threw.
      expect(s.timeline.at(-1)).toMatchObject({ name: "Failed", detail: "item store unavailable", state: "failed" });
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(WorkflowFailedError);
  });

  it("fails invalid input without retrying", async () => {
    const activities = mockActivities(SMALL);
    const error = await run({ itemId: "x" }, activities).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(WorkflowFailedError);
    const cause = (error as WorkflowFailedError).cause;
    expect(cause).toBeInstanceOf(ApplicationFailure);
    expect((cause as ApplicationFailure).type).toBe("InvalidInput");
    expect(activities.readItem).not.toHaveBeenCalled();
  });
});
