// promptfoo provider: runs one labelled question through the deployed agent, end to end (real MCP
// servers and SQL, real models through LiteLLM), and returns where the case stands once the answer
// is out: waiting for a decision on recommendations, open for follow-ups, or finished. The case is
// then terminated, so the eval never approves anything. Answers and proposed recommendations are
// recorded in the synthetic bill's database (reset it afterwards with scripts/local/finops-load.sh).
//
// TEMPORAL_ADDRESS (default localhost:7233, via kubectl port-forward), EVAL_RUN (a tag for workflow ids).
import { Client, Connection } from "@temporalio/client";

const ANSWERED_STAGES = new Set(["awaiting_review", "open_for_follow_up", "done"]);
const TIMEOUT_MS = 6 * 60 * 1000;
const run = process.env.EVAL_RUN ?? new Date().toISOString().replace(/[-:T]/g, "").slice(0, 12);

let clientPromise;
function client() {
  clientPromise ??= Connection.connect({ address: process.env.TEMPORAL_ADDRESS ?? "localhost:7233" }).then((connection) => new Client({ connection }));
  return clientPromise;
}

export default class FinopsQuestionProvider {
  id() {
    return "finops-cost-sentinel";
  }

  async callApi(_prompt, context) {
    const { id, question } = context.vars;
    const c = await client();
    const workflowId = `eval-${run}-${id.toLowerCase()}`;
    const started = Date.now();
    const handle = await c.workflow.start("answerCostQuestion", { taskQueue: "finops-cost-sentinel", workflowId, args: [{ question, asker: "eval" }] });

    let state;
    for (;;) {
      try {
        state = await handle.query("caseState");
      } catch {
        state = undefined; // not started yet
      }
      if (state && ANSWERED_STAGES.has(state.stage)) break;
      if (Date.now() - started > TIMEOUT_MS) {
        await handle.terminate("eval: no answer within 6 minutes").catch(() => undefined);
        return { error: `timed out at stage ${state?.stage ?? "unknown"}` };
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
    if (state.stage !== "done") await handle.terminate(`eval: stopped at ${state.stage}`).catch(() => undefined);

    const a = state.answer;
    const costUsd = state.usage.reduce((sum, u) => sum + (u.costUsd ?? 0), 0);
    const summary = {
      workflowId,
      seconds: Math.round((Date.now() - started) / 1000),
      stage: state.stage,
      status: state.status ?? null,
      reasons: state.reasons,
      answer: a
        ? {
            cause: a.cause,
            reconciled: a.reconciled,
            reconcileProblems: a.reconcileProblems,
            text: a.text,
            headline: a.headline,
            dimension: a.dimension ?? null,
            topDriver: a.drivers[0] ? { dimension: a.drivers[0].dimension, key: a.drivers[0].key, deltaCents: a.drivers[0].deltaCents } : undefined,
            drivers: a.drivers.map((d) => `${d.key} ${d.cause} ${d.deltaCents}`),
            scope: a.scope,
            dataFindings: a.dataFindings ?? null,
          }
        : null,
      recommendations: state.recommendations.map((r) => ({ type: r.type, resourceId: r.resourceId, monthlySavingCents: r.monthlySavingCents })),
      evidence: state.evidence.map((e) => `${e.ref} ${e.source}`),
      toolCalls: state.toolCalls.length,
      refusedCalls: state.toolCalls.filter((t) => t.outcome === "refused").map((t) => t.ref),
      usage: state.usage,
      costUsd,
    };
    return { output: JSON.stringify(summary), cost: costUsd };
  }
}
