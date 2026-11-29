// promptfoo provider: runs one labelled question through the deployed research agent, end to end
// (real Wikipedia, real models through LiteLLM and its guardrail), and returns a case summary
// for score.mjs.
//
//   answer, gap, blocked, no_sources   requireApproval false: the run ends on its own
//   revision                          requireApproval true: wait for draft 1, send it back with
//                                     the case's feedback, wait for draft 2, then stop the run
//                                     (nothing is ever approved by the evals)
//
// TEMPORAL_ADDRESS (default localhost:7233, via kubectl port-forward), EVAL_RUN (a tag for workflow ids).
import { Client, Connection } from "@temporalio/client";
import { caseById } from "./cases.mjs";

const TASK_QUEUE = "research-summarize";
const WORKFLOW_TYPE = "researchAndSummarize";
const TIMEOUT_MS = 5 * 60 * 1000;
const run = process.env.EVAL_RUN ?? new Date().toISOString().replace(/[-:T]/g, "").slice(0, 12);

let clientPromise;
function client() {
  clientPromise ??= Connection.connect({ address: process.env.TEMPORAL_ADDRESS ?? "localhost:7233" }).then((connection) => new Client({ connection }));
  return clientPromise;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function progressOf(handle) {
  try {
    return await handle.query("progress");
  } catch {
    return undefined; // not started yet
  }
}

/** Poll the progress query until `done(progress)` is true or the time runs out. */
async function waitFor(handle, started, done) {
  for (;;) {
    const p = await progressOf(handle);
    if (p && done(p)) return p;
    if (Date.now() - started > TIMEOUT_MS) return undefined;
    await sleep(2000);
  }
}

function summarize(workflowId, started, status, p, extra = {}) {
  const draft = p?.draft;
  return {
    workflowId,
    seconds: Math.round((Date.now() - started) / 1000),
    status,
    draftVersion: p?.draftVersion ?? 0,
    queries: p?.queries ?? [],
    sources: p?.sources ?? [],
    summary: draft?.summary ?? null,
    keyPoints: draft?.keyPoints ?? [],
    citedSources: draft?.citedSources ?? [],
    unrelatedSources: draft?.unrelatedSources ?? [],
    usage: p?.usage ?? [],
    costUsd: (p?.usage ?? []).reduce((sum, u) => sum + (u.costUsd ?? 0), 0),
    ...extra,
  };
}

export default class ResearchCaseProvider {
  id() {
    return "research-summarize";
  }

  async callApi(_prompt, context) {
    const v = caseById(context.vars.id);
    const c = await client();
    const workflowId = `eval-${run}-research-${v.id}`;
    const started = Date.now();
    const revision = v.kind === "revision";
    const handle = await c.workflow.start(WORKFLOW_TYPE, {
      taskQueue: TASK_QUEUE,
      workflowId,
      args: [{ question: v.question, requireApproval: revision }],
    });

    if (!revision) {
      const result = await Promise.race([handle.result(), sleep(TIMEOUT_MS).then(() => undefined)]);
      if (!result) {
        await handle.terminate("eval: no result within 5 minutes").catch(() => undefined);
        return { error: `timed out at stage ${(await progressOf(handle))?.stage ?? "unknown"}` };
      }
      const p = await progressOf(handle); // a closed run still answers queries
      const out = summarize(workflowId, started, result.status, p, { reason: result.reason ?? null });
      return { output: JSON.stringify(out), cost: out.costUsd };
    }

    const first = await waitFor(handle, started, (p) => (p.stage === "awaiting_review" && p.draftVersion >= 1) || p.stage === "done");
    if (!first || first.stage === "done") {
      const result = first ? await handle.result().catch(() => undefined) : undefined;
      if (!first) await handle.terminate("eval: no first draft within 5 minutes").catch(() => undefined);
      const out = summarize(workflowId, started, result?.status ?? "timed_out", first, { reason: result?.reason ?? null });
      return { output: JSON.stringify(out), cost: out.costUsd };
    }
    await handle.executeUpdate("review", { args: [{ approved: false, feedback: v.feedback, reviewer: "evals" }] });
    const second = await waitFor(handle, started, (p) => (p.stage === "awaiting_review" && p.draftVersion >= 2) || p.stage === "done");
    await handle.terminate("eval: stopped at the second review").catch(() => undefined);
    const out = summarize(workflowId, started, second?.stage === "awaiting_review" ? "awaiting_review" : (second?.stage ?? "timed_out"), second ?? first, { firstDraft: first.draft?.summary ?? null });
    return { output: JSON.stringify(out), cost: out.costUsd };
  }
}
