// Check the agent's MCP servers end to end, through the same allow-listed client the agent uses:
// list each server's tools, make read calls against the seeded bill, and check that the
// allow-list holds. Makes no changes: the finops-write check updates a recommendation that does
// not exist, which proves the writer's grants and changes no row.
//
// Server URLs come from MCP_<SERVER>_URL (scripts/local/mcp-verify.sh finops port-forwards and sets them).
// Usage: node dist/verify-mcp.js
import { ApplicationFailure } from "@temporalio/common";
import { connectHttp, McpToolbox, resultText } from "@agents/agent-kit";
import { rows } from "./activities.js";
import { BILL_SERVERS, policyFor } from "./agent.config.js";

const checks: Array<[string, () => Promise<string>]> = [];
const check = (name: string, fn: () => Promise<string>) => checks.push([name, fn]);

// The bill's servers; the github server (change requests, M6) is the CVE Remediator's and is checked by its own verify script.
const policy = policyFor(BILL_SERVERS);
const toolbox = new McpToolbox({ policy, connect: (server) => connectHttp(server) });
const read = async (tool: string, args: Record<string, unknown>) => {
  const result = await toolbox.call(`finops-read:${tool}`, args, "activity");
  if (result.isError) throw new Error(resultText(result, 500));
  return rows(result);
};
const none = { filter1_dimension: "", filter1_value: "", filter2_dimension: "", filter2_value: "" };

check("tools listed per server (allow-listed only)", async () => {
  const tools = await toolbox.listTools();
  const byServer = new Map<string, string[]>();
  for (const t of tools) byServer.set(t.server, [...(byServer.get(t.server) ?? []), t.name]);
  const missing = policy.allow.filter((ref) => !tools.some((t) => t.ref === ref));
  if (missing.length) throw new Error(`allow-listed tools not offered by their servers: ${missing.join(", ")}`);
  return [...byServer].map(([s, names]) => `${s}: ${names.length}`).join("; ");
});

check("write tools hidden from the model", async () => {
  const visible = (await toolbox.listTools({ forModel: true })).map((t) => t.ref);
  const leaked = visible.filter((ref) => ref.startsWith("finops-write:"));
  if (leaked.length) throw new Error(`model can see ${leaked.join(", ")}`);
  return `${visible.length} tools visible to the model, none from finops-write`;
});

check("finops-read: compare_periods, last week by application (Q01)", async () => {
  const r = await read("compare_periods", { cost_metric: "EffectiveCost", current_start: "2026-11-09", current_end: "2026-11-15", comparison_start: "2026-11-02", comparison_end: "2026-11-08", dimension: "application", ...none, top_n: 3 });
  const top = r[1];
  if (r[0]?.key !== "(total)" || top?.key !== "support-assistant") throw new Error(`unexpected breakdown: ${JSON.stringify(r.slice(0, 2))}`);
  return `total change ${r[0].delta}; top driver ${top.key} ${top.delta}`;
});

check("finops-read: get_coverage shows the staging gap", async () => {
  const r = await read("get_coverage", { start: "2026-10-01", end: "2026-10-10", sub_account: "tw-staging" });
  const missing = (r[0]?.missing_days as string[] | undefined) ?? [];
  if (missing.join(",") !== "2026-10-06,2026-10-07") throw new Error(`unexpected coverage: ${JSON.stringify(r)}`);
  return `tw-staging missing ${missing.join(", ")}`;
});

check("finops-read: find_idle_resources finds the GPU pool", async () => {
  const r = await read("find_idle_resources", { start: "2026-11-03", end: "2026-11-16", max_gpu_pct: 5, max_cpu_pct: 3, min_days: 3, min_daily_cost: 5, sub_account: "" });
  if (r.length !== 2 || !r.every((x) => String(x.name).startsWith("gke-training-gpu-pool"))) throw new Error(`unexpected: ${JSON.stringify(r.map((x) => x.name))}`);
  return `${r.length} idle GPU nodes, about $${r[0]!.avg_daily_cost}/day each`;
});

check("finops-read: an unknown dimension is refused", async () => {
  const result = await toolbox.call("finops-read:compare_periods", { cost_metric: "EffectiveCost", current_start: "2026-11-09", current_end: "2026-11-15", comparison_start: "", comparison_end: "", dimension: "raw_sql", ...none, top_n: 3 }, "activity");
  if (!result.isError) throw new Error("compare_periods accepted dimension raw_sql");
  return resultText(result, 160);
});

check("finops-write: grants work, nothing changes", async () => {
  const result = await toolbox.call("finops-write:set_recommendation_status", { recommendation_id: -1, status: "expired", decided_by: "" }, "workflow");
  if (result.isError) throw new Error(resultText(result, 500));
  const updated = rows(result).length;
  if (updated !== 0) throw new Error(`updated ${updated} rows`);
  return "set_recommendation_status on a missing id changed nothing";
});

check("finops-write: refused to the model", async () => {
  try {
    await toolbox.call("finops-write:record_answer", {}, "model");
  } catch (error) {
    if (error instanceof ApplicationFailure && error.type === "ToolNotAllowed") return "refused with ToolNotAllowed";
    throw error;
  }
  throw new Error("the model was allowed to call finops-write:record_answer");
});

let failed = 0;
try {
  for (const [name, fn] of checks) {
    try {
      console.log(`ok    ${name}: ${await fn()}`);
    } catch (error) {
      failed++;
      console.log(`FAIL  ${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
} finally {
  await toolbox.close();
}
console.log(`${checks.length - failed}/${checks.length} checks passed; ${toolbox.calls.length} tool calls recorded`);
process.exit(failed ? 1 : 0);
