// promptfoo provider: runs one labelled item through the deployed agent and returns a case
// summary for score.mjs. Nothing is ever approved by the evals:
//   direct   the rules let the agent finish on its own: wait for the result
//   gate     a person must approve: read the state at awaiting_review, then terminate the run
//
// TEMPORAL_ADDRESS (default localhost:7233, via kubectl port-forward), EVAL_RUN (a tag for workflow ids).
import { Client, Connection } from "@temporalio/client";
import { agentConfig } from "../dist/agent.config.js";
import { caseStateQuery } from "../dist/signals.js";
import { caseById } from "./cases.mjs";

const TIMEOUT_MS = 5 * 60 * 1000;
const run = process.env.EVAL_RUN ?? new Date().toISOString().replace(/[-:T]/g, "").slice(0, 12);

let clientPromise;
function client() {
  clientPromise ??= Connection.connect({ address: process.env.TEMPORAL_ADDRESS ?? "localhost:7233" }).then((connection) => new Client({ connection }));
  return clientPromise;
}

/**
 * An eval run's workflow id. It starts with "eval-", never the case prefix: the portal lists an agent's
 * cases by that prefix, so eval runs stay out of it (as the invoice and research suites do).
 */
export function evalWorkflowId(runTag, caseId) {
  return `eval-${runTag}-${agentConfig.name}-${caseId}`;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function stateOf(handle) {
  try {
    return await handle.query(caseStateQuery);
  } catch {
    return undefined; // not started yet
  }
}

/** Poll the caseState query until the case waits for a person or ends, or the time runs out. */
async function waitForSettled(handle, started) {
  for (;;) {
    const s = await stateOf(handle);
    if (s && ["awaiting_review", "done", "failed"].includes(s.stage)) return s;
    if (Date.now() - started > TIMEOUT_MS) return undefined;
    await sleep(2000);
  }
}

function summarize(workflowId, started, state) {
  const costUsd = (state?.usage ?? []).reduce((sum, u) => sum + (u.costUsd ?? 0), 0);
  return {
    workflowId,
    seconds: Math.round((Date.now() - started) / 1000),
    stage: state?.stage ?? "timed_out",
    status: state?.status ?? null,
    itemId: state?.itemId ?? null,
    route: state?.route ?? null,
    proposal: state?.proposal ?? null,
    costUsd,
  };
}

export default class CaseProvider {
  id() {
    return agentConfig.name;
  }

  async callApi(_prompt, context) {
    const c = caseById(context.vars.id);
    const temporal = await client();
    const workflowId = evalWorkflowId(run, c.id);
    const started = Date.now();
    const handle = await temporal.workflow.start(agentConfig.workflowType, {
      taskQueue: agentConfig.taskQueue,
      workflowId,
      args: [{ itemId: c.itemId }],
    });

    const state = await waitForSettled(handle, started);
    if (!state) {
      await handle.terminate("eval: no result within 5 minutes").catch(() => undefined);
      return { error: `timed out at stage ${(await stateOf(handle))?.stage ?? "unknown"}` };
    }
    if (state.stage === "awaiting_review") await handle.terminate("eval: stopped at the review gate").catch(() => undefined);
    const out = summarize(workflowId, started, state);
    return { output: JSON.stringify(out), cost: out.costUsd };
  }
}
