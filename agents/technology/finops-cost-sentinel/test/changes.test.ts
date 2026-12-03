// M6: approved recommendations go out as a change request - one pull request in the pinned
// repository, adding finops/changes/<case>.yaml for the owning team to merge (or not).
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import type { McpCallResult, McpConnection } from "@agents/agent-kit";
import { createActivities } from "../dist/activities.js";
import { agentConfig, BILL_SERVERS, policyFor } from "../dist/agent.config.js";
import { changeBranch, changeFile, changePath, changePullRequest } from "../dist/changes.js";
import type { Recommendation } from "../dist/index.js";

const recs: Recommendation[] = [
  {
    id: 7,
    type: "rightsize",
    resourceId: "//compute.googleapis.com/projects/tw-prod/zones/us-central1-a/instances/orders-api-1",
    resourceName: "orders-api-1",
    subAccountId: "tw-prod",
    team: "orders",
    monthlySavingCents: 28_337,
    basis: "CE-N2-STD-16 list price 0.776900/hour minus CE-N2-STD-8 0.388500/hour, x 24 hours x 30.4 days",
    rationale: "p95 CPU at most 23.9% on each of the last 14 days; CE-N2-STD-16 → CE-N2-STD-8 [E9]; saving per estimate_savings [E10].",
    evidenceRefs: ["E9", "E10"],
    change: { from: "CE-N2-STD-16", to: "CE-N2-STD-8" },
    status: "approved",
    decidedBy: "orders.lead",
  },
  {
    id: 8,
    type: "stop_idle",
    resourceId: "//compute.googleapis.com/projects/tw-ml-research/zones/us-central1-a/instances/gke-training-gpu-pool-1",
    resourceName: "gke-training-gpu-pool-1",
    subAccountId: "tw-ml-research",
    monthlySavingCents: 1_071_782,
    basis: "average daily effective cost over the 7 days to 2026-11-16 (352.56) x 30.4 days",
    rationale: "GPU utilization under 5% every day since 2026-11-03 [E11].",
    evidenceRefs: ["E11"],
    status: "approved",
    decidedBy: "orders.lead",
  },
];
const input = { caseId: "cost-12", question: "Which prod VMs are bigger than they need to be?", approver: "orders.lead", approvedOn: "2026-11-30", recommendations: recs };

describe("the change request", () => {
  it("is one branch and one file per case, under finops/", () => {
    expect(changeBranch("cost-12")).toBe("finops/cost-12");
    expect(changePath("cost-12")).toBe("finops/changes/cost-12.yaml");
  });

  it("lists each approved change with its saving, evidence and how to undo it", () => {
    const file = changeFile(input);
    expect(file).toContain("case: cost-12");
    expect(file).toContain("approved_by: orders.lead");
    expect(file).toContain("  - action: rightsize\n    resource: //compute.googleapis.com/projects/tw-prod/zones/us-central1-a/instances/orders-api-1\n    project: tw-prod\n    owner: orders\n    change: CE-N2-STD-16 -> CE-N2-STD-8");
    expect(file).toContain("    monthly_saving_usd: 283.37");
    expect(file).toContain("    undo: resize back to CE-N2-STD-16");
    expect(file).toContain("  - action: stop_idle");
    expect(file).toContain("    owner: (no owner tag)");
    expect(file).toContain("    undo: start the machine again");
    expect(file).toContain("total_monthly_saving_usd: 11001.19");
    // Quoted where YAML would otherwise misread the text.
    expect(file).toContain('question: "Which prod VMs are bigger than they need to be?"');
  });

  it("is valid YAML that a team's tooling can read back", () => {
    const doc = parse(changeFile(input)) as { case: string; changes: Array<Record<string, unknown>>; total_monthly_saving_usd: number };
    expect(doc.case).toBe("cost-12");
    expect(doc.changes.map((c) => [c.action, c.change, c.undo])).toEqual([
      ["rightsize", "CE-N2-STD-16 -> CE-N2-STD-8", "resize back to CE-N2-STD-16"],
      ["stop_idle", "running -> stopped", "start the machine again"],
    ]);
    expect(doc.changes[0]!.evidence).toEqual(["E9", "E10"]);
    expect(doc.total_monthly_saving_usd).toBe(11001.19);
  });

  it("only carries approved recommendations", () => {
    const file = changeFile({ ...input, recommendations: [{ ...recs[0]!, status: "rejected" }, recs[1]!] });
    expect(file).not.toContain("orders-api-1");
    expect(file).toContain("gke-training-gpu-pool-1");
  });

  it("explains itself in the pull request, and says the agent changes nothing", () => {
    const pr = changePullRequest(input);
    expect(pr.title).toBe("FinOps: 2 approved cost changes from cost-12 ($11,001.19 a month)");
    expect(pr.body).toContain("orders.lead approved");
    expect(pr.body).toContain("| rightsize | orders-api-1 | tw-prod | orders | $283.37 |");
    expect(pr.body).toMatch(/Merging this records the owning teams' agreement; the agent changes no infrastructure/);
    expect(pr.labels).toEqual(["finops", "cost-change"]);
  });
});

describe("openChangeRequest activity", () => {
  /** A fake github MCP server: records calls, answers like apps/mcp-github. */
  function fakeGithub(options: { failOn?: string; branchExists?: boolean } = {}) {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const reply = (value: unknown): McpCallResult => ({ content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value });
    const connection: McpConnection = {
      async listTools() {
        return ["get_main_sha", "create_branch", "push_files", "create_pull_request"].map((name) => ({ name, inputSchema: { type: "object" } }));
      },
      async callTool(name, args) {
        calls.push({ name, args });
        if (options.failOn === name) return { isError: true, content: [{ type: "text", text: `${name} failed` }] };
        if (name === "get_main_sha") return reply({ sha: "abc123" });
        if (name === "create_branch") return options.branchExists ? { isError: true, content: [{ type: "text", text: "branch finops/cost-12 already exists at abc123, not def456" }] } : reply({ created: true });
        if (name === "push_files") return reply({ sha: "c0ffee" });
        if (name === "create_pull_request") return reply({ number: 41, url: "https://github.com/acme/fleet/pull/41", existed: false });
        throw new Error(`unexpected ${name}`);
      },
      async close() {},
    };
    return { calls, connection };
  }
  const activitiesWith = (connect: (server: string) => Promise<McpConnection>) => createActivities({ models: {} as never, connect });

  it("branches from main, pushes the change file and opens the pull request, through the allow-listed workflow-only tools", async () => {
    const gh = fakeGithub();
    const result = await activitiesWith(async () => gh.connection).openChangeRequest(input);
    expect(result).toMatchObject({ opened: true, number: 41, url: "https://github.com/acme/fleet/pull/41", branch: "finops/cost-12", path: "finops/changes/cost-12.yaml" });
    expect(gh.calls.map((c) => c.name)).toEqual(["get_main_sha", "create_branch", "push_files", "create_pull_request"]);
    expect(gh.calls[1]!.args).toEqual({ branch: "finops/cost-12", sha: "abc123", resetIfNoOpenPr: true });
    const push = gh.calls[2]!.args as { baseSha: string; files: Array<{ path: string; content: string }> };
    expect(push.baseSha).toBe("abc123");
    expect(push.files).toEqual([{ path: "finops/changes/cost-12.yaml", content: changeFile(input) }]);
    expect(result.calls.every((c) => c.caller === "workflow" && c.outcome === "ok")).toBe(true);
    for (const ref of ["github:get_main_sha", "github:create_branch", "github:push_files", "github:create_pull_request"]) {
      expect(agentConfig.tools.allow).toContain(ref);
      expect(agentConfig.tools.workflowOnly).toContain(ref);
    }
  });

  it("a retry finds its own branch already made and carries on", async () => {
    const gh = fakeGithub({ branchExists: true });
    const result = await activitiesWith(async () => gh.connection).openChangeRequest(input);
    expect(result.opened).toBe(true);
  });

  it("fails (for Temporal to retry) when a GitHub write fails", async () => {
    const gh = fakeGithub({ failOn: "push_files" });
    await expect(activitiesWith(async () => gh.connection).openChangeRequest(input)).rejects.toThrow(/push_files failed/);
  });

  it("only the change request reaches the github server: the analysis toolboxes never open it", async () => {
    const opened: string[] = [];
    const acts = activitiesWith(async (server) => {
      opened.push(server);
      return { listTools: async () => [], callTool: async () => ({ content: [{ type: "text", text: "{\"application\":\"x\",\"team\":\"t\",\"contact\":\"c\"}" }] }), close: async () => {} };
    });
    await acts.lookupOwners({ applications: ["x"] });
    expect(opened).toEqual(["finops-read"]);
    expect(policyFor(BILL_SERVERS).allow.some((r: string) => r.startsWith("github:"))).toBe(false);
  });

  it("refuses to open a pull request with nothing approved", async () => {
    const gh = fakeGithub();
    await expect(activitiesWith(async () => gh.connection).openChangeRequest({ ...input, recommendations: recs.map((r) => ({ ...r, status: "rejected" as const })) })).rejects.toThrow(/nothing approved/);
    expect(gh.calls).toEqual([]);
  });
});
