import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Context, log } from "@temporalio/activity";
import { ApplicationFailure } from "@temporalio/common";
import {
  connectHttp,
  gatewayCostUsd,
  loadSkills,
  MODEL_CALL,
  McpToolbox,
  replayKey,
  resultText,
  runToolLoop,
  skillsPrompt,
  skillVersions,
  toActivityFailure,
  withHeartbeat,
  type McpCallResult,
  type McpConnection,
  type McpToolboxOptions,
  type ModelAlias,
  type ToolCallRecord,
  type ToolCaller,
} from "@agents/agent-kit";
import { generateText, Output, type LanguageModel } from "ai";
import { agentConfig, BILL_SERVERS, policyFor } from "./agent.config.js";
import { addDays, breakdownFrom, days, detectInstructions, filterArgs, OTHER, toCents, type Breakdown, type Filter, type Scope } from "./analysis.js";
import { changeBranch, changeFile, changePath, changePullRequest, type ChangeRequestInput } from "./changes.js";
import { EXPLAIN_SYSTEM, explainPrompt, INVESTIGATE_SYSTEM, investigatePrompt, SCOPE_SYSTEM, scopePrompt, splitNotes } from "./prompts/index.js";
import { addCall, emptyProgress, resumeFrom, type Progress } from "./progress.js";
import { ExplanationSchema, ScopeSchema, type ExplanationOutput, type ScopeOutput, type WasteCheck } from "./schemas.js";
import type { DataFindings, Evidence, RecommendationType, Usage } from "./types.js";

const EXCERPT_CHARS = 2_000;
/** What the model sees of a tool result (McpToolbox's default maxResultChars). */
const MODEL_RESULT_CHARS = 20_000;
const excerptOf = (text: string) => (text.length > EXCERPT_CHARS ? `${text.slice(0, EXCERPT_CHARS)}\n[cut at ${EXCERPT_CHARS} characters]` : text);

export interface ActivityDeps {
  models: Record<ModelAlias, LanguageModel>;
  /** Opens a session with an MCP server. Default: Streamable HTTP to the in-cluster Service. */
  connect?: (server: string) => Promise<McpConnection>;
  /** Where skills live: the agent's own first, then shared. */
  skillRoots?: string[];
}

export function defaultSkillRoots(): string[] {
  const own = fileURLToPath(new URL("../skills/", import.meta.url));
  const shared = dirname(fileURLToPath(import.meta.resolve("@agents/skills/package.json")));
  return [own, shared];
}

/** MCP Toolbox rows: one JSON object per text block. */
export function rows(result: McpCallResult): Array<Record<string, unknown>> {
  if (result.isError) throw new Error(resultText(result, 500));
  return result.content
    .filter((c) => c.type === "text" && c.text?.trim() && c.text.trim() !== "null")
    .map((c) => JSON.parse(c.text!) as Record<string, unknown>);
}

const usageOf = (step: string, model: string, u: { inputTokens?: number; outputTokens?: number }, costUsd: number): Usage => ({
  step,
  model,
  inputTokens: u.inputTokens ?? 0,
  outputTokens: u.outputTokens ?? 0,
  costUsd,
});

/** compare_periods arguments for a scope. */
export function compareArgs(scope: Pick<Scope, "metric" | "current" | "comparison" | "filters">, dimension: string, topN: number = agentConfig.analysis.topN) {
  return {
    cost_metric: scope.metric,
    current_start: scope.current.start,
    current_end: scope.current.end,
    comparison_start: scope.comparison?.start ?? "",
    comparison_end: scope.comparison?.end ?? "",
    dimension,
    ...filterArgs(scope.filters),
    top_n: topN,
  };
}

/** The scope a compare_periods call was made at, read back from its arguments. */
export function scopeOfCompareArgs(args: Record<string, unknown>): Breakdown["scope"] {
  const s = (k: string) => String(args[k] ?? "");
  const filters: Filter[] = [];
  for (const n of [1, 2]) if (s(`filter${n}_dimension`)) filters.push({ dimension: s(`filter${n}_dimension`) as Filter["dimension"], value: s(`filter${n}_value`) });
  return {
    metric: s("cost_metric") === "BilledCost" ? "BilledCost" : "EffectiveCost",
    current: { start: s("current_start"), end: s("current_end") },
    ...(s("comparison_start") ? { comparison: { start: s("comparison_start"), end: s("comparison_end") } } : {}),
    filters,
  };
}

export interface WasteCandidate {
  type: RecommendationType;
  resourceId: string;
  resourceName: string;
  subAccountId: string;
  team?: string;
  monthlySavingCents: number;
  basis: string;
  rationale: string;
  evidenceRefs: string[];
  change?: { from: string; to: string };
}

/**
 * Every side effect of the agent. Each runs as a Temporal activity: retried by policy, never
 * repeated once complete. Each opens its own allow-listed MCP toolbox and returns the calls it
 * made, so they land in the workflow history and the portal's inspector.
 */
export function createActivities({ models, connect = (server) => connectHttp(server), skillRoots = defaultSkillRoots() }: ActivityDeps) {
  const withToolbox = async <T>(
    fn: (toolbox: McpToolbox) => Promise<T>,
    hooks: Pick<McpToolboxOptions, "onResult" | "onCall" | "replay"> = {},
    servers: readonly string[] = BILL_SERVERS,
  ): Promise<T & { calls: ToolCallRecord[] }> => {
    const toolbox = new McpToolbox({ policy: policyFor(servers), connect, ...hooks });
    try {
      const value = await fn(toolbox);
      return { ...value, calls: toolbox.calls };
    } finally {
      await toolbox.close();
    }
  };
  const skills = async (names: string[]) => {
    const loaded = await loadSkills(skillRoots, names);
    return { text: skillsPrompt(loaded), versions: skillVersions(loaded) };
  };
  const call = (toolbox: McpToolbox, ref: string, args: Record<string, unknown>, caller: ToolCaller = "workflow") => toolbox.call(ref, args, caller);
  const evidenceOf = (ref: string, source: string, args: Record<string, unknown>, result: McpCallResult, breakdown?: Breakdown): Evidence => ({
    ref,
    source,
    args,
    excerpt: excerptOf(resultText(result, MODEL_RESULT_CHARS)) || "(no rows)",
    ...(breakdown ? { breakdown } : {}),
  });
  const compare = async (t: McpToolbox, ref: string, scope: Breakdown["scope"], dimension: string, caller: ToolCaller = "workflow") => {
    const args = compareArgs(scope, dimension);
    const result = await call(t, "finops-read:compare_periods", args, caller);
    return evidenceOf(ref, "finops-read:compare_periods", args, result, breakdownFrom(scope, dimension, rows(result)));
  };

  return {
    /** 1. Read the question as a governed scope (fast model). */
    async scopeQuestion(input: { question: string; previous?: { question: string; scope: Scope } }) {
      try {
        const skill = await skills(["focus-cost-analysis", "untrusted-content"]);
        const { output, usage, response } = await withHeartbeat((abortSignal, beat) =>
          (beat(emptyProgress("Reading the question")),
          generateText({
            ...MODEL_CALL,
            abortSignal,
            model: models[agentConfig.models.scope],
            system: `${SCOPE_SYSTEM}\n\n${skill.text}`,
            prompt: scopePrompt(input.question, agentConfig.analysis.today, input.previous),
            output: Output.object({ schema: ScopeSchema }),
          })),
        );
        return { scope: output as ScopeOutput, skillVersions: skill.versions, usage: usageOf("scope", agentConfig.models.scope, usage, gatewayCostUsd(response.headers)) };
      } catch (error) {
        throw toActivityFailure(error);
      }
    },

    /** 2. The headline change at the question's scope. */
    async measure(input: { scope: Scope; ref: string }) {
      return withToolbox(async (t) => ({ evidence: await compare(t, input.ref, input.scope, "") }));
    },

    /** A breakdown at the question's scope, when the investigation did not take one. */
    async breakdown(input: { scope: Scope; dimension: string; ref: string }) {
      return withToolbox(async (t) => ({ evidence: await compare(t, input.ref, input.scope, input.dimension) }));
    },

    /**
     * 3. Data checks, always run: export coverage over both periods and the change by charge
     * category. The shares are computed here, not by the model.
     */
    async dataChecks(input: { scope: Scope; headlineDeltaCents: number; nextRef: number }) {
      return withToolbox(async (t) => {
        const { scope } = input;
        const periods = [{ name: "current" as const, period: scope.current }, ...(scope.comparison ? [{ name: "comparison" as const, period: scope.comparison }] : [])];
        const start = periods.map((p) => p.period.start).sort()[0]!;
        const end = scope.current.end;
        const project = scope.filters.find((f) => f.dimension === "sub_account")?.value ?? "";
        const coverageArgs = { start, end, sub_account: project };
        const coverageResult = await call(t, "finops-read:get_coverage", coverageArgs);
        const coverage = evidenceOf(`E${input.nextRef}`, "finops-read:get_coverage", coverageArgs, coverageResult);
        const byCategory = await compare(t, `E${input.nextRef + 1}`, scope, "charge_category");

        const missing: DataFindings["missing"] = [];
        let gapCents = 0;
        for (const row of rows(coverageResult)) {
          const all = (row.missing_days as string[] | null) ?? [];
          for (const { name, period } of periods) {
            const inPeriod = all.filter((d) => d >= period.start && d <= period.end);
            if (inPeriod.length === 0) continue;
            missing.push({ subAccountId: String(row.sub_account_id), days: inPeriod, period: name });
            // The project's average day in that period, at the question's filters, times the missing
            // days. The tools take two filters: the project always, and the question's other filter
            // if there is room (with two others, the estimate keeps the first, so it can only overstate).
            const project = { dimension: "sub_account" as const, value: String(row.sub_account_id) };
            const filters = [project, ...scope.filters.filter((f) => f.dimension !== "sub_account")].slice(0, 2);
            const daily = rows(await call(t, "finops-read:daily_cost", { cost_metric: scope.metric, start: period.start, end: period.end, ...filterArgs(filters) }));
            const present = daily.filter((d) => !inPeriod.includes(String(d.day)));
            const avg = present.length ? present.reduce((s, d) => s + toCents(d.cost), 0) / present.length : 0;
            gapCents += Math.round(avg * inPeriod.length);
          }
        }
        const nonUsageDeltaCents = byCategory.breakdown!.rows.filter((r) => r.key !== "Usage" && r.key !== OTHER).reduce((s, r) => s + r.deltaCents, 0);
        const base = Math.abs(input.headlineDeltaCents);
        const share = (cents: number) => (base === 0 ? 0 : Math.min(1, Math.abs(cents) / base));
        const findings: DataFindings = { missing, gapCents, nonUsageDeltaCents, gapShare: share(gapCents), nonUsageShare: share(nonUsageDeltaCents) };
        return { evidence: [coverage, byCategory], findings };
      });
    },

    /** 4. Model-driven investigation over the read-only tools, bounded by investigateRounds. */
    async investigate(input: { question: string; scope: Scope; evidence: Evidence[]; findings: DataFindings; nextRef: number }) {
      const evidence: Evidence[] = [];
      let detected: string | undefined;
      const resume = resumeFrom(Context.current().info.heartbeatDetails);
      let progress: Progress = { ...emptyProgress("Investigating"), results: [...resume.replay].map(([key, text]) => ({ key, text })) };
      let report: (details: unknown) => void = () => {};
      const cite = (record: ToolCallRecord, text: string, args: Record<string, unknown>) => {
        const ref = `E${input.nextRef + evidence.length}`;
        let breakdown: Breakdown | undefined;
        if (record.ref === "finops-read:compare_periods") {
          try {
            const parsed = text.split("\n").filter((l) => l.trim().startsWith("{")).map((l) => JSON.parse(l) as Record<string, unknown>);
            breakdown = breakdownFrom(scopeOfCompareArgs(args), String(args.dimension ?? ""), parsed);
          } catch {
            // A result cut short or not in rows: kept as text evidence only.
          }
        }
        detected ??= detectInstructions(text);
        evidence.push({ ref, source: record.ref, args, excerpt: excerptOf(text) || "(no rows)", ...(breakdown ? { breakdown } : {}) });
      };
      const onResult = (record: ToolCallRecord, result: McpCallResult, args: Record<string, unknown> = record.args) => {
        const ok = record.caller === "model" && record.outcome === "ok";
        const text = ok ? resultText(result, MODEL_RESULT_CHARS) : undefined;
        if (text !== undefined) cite(record, text, args);
        progress = addCall(progress, record, text, args);
        report(progress);
      };
      const onCall = (record: ToolCallRecord, args: Record<string, unknown> = record.args) => {
        if (record.replayed) {
          const text = resume.replay.get(replayKey(record.ref, args)) ?? "";
          cite(record, text, args);
          progress = addCall(progress, record, text, args);
          report(progress);
        } else if (record.outcome !== "ok" || record.caller !== "model") {
          progress = addCall(progress, record);
          report(progress);
        }
      };
      try {
        return await withToolbox(async (t) => {
          const skill = await skills(["focus-cost-analysis", "untrusted-content"]);
          const loop = await withHeartbeat((abortSignal, beat) => {
            report = beat;
            beat(progress);
            return runToolLoop({
              model: models[agentConfig.models.investigate],
              system: `${INVESTIGATE_SYSTEM}\n\n${skill.text}`,
              prompt: investigatePrompt(input.question, input.scope, input.evidence, input.findings),
              toolbox: t,
              maxSteps: agentConfig.limits.investigateRounds + 1,
              abortSignal,
            });
          });
          log.info("investigation done", { steps: loop.steps, calls: loop.calls.length, stoppedAtLimit: loop.stoppedAtLimit });
          const split = splitNotes(loop.text);
          return {
            notes: split.notes,
            ...(split.narration ? { narration: split.narration } : {}),
            instructions: split.instructions ?? detected,
            evidence,
            steps: loop.steps,
            stoppedAtLimit: loop.stoppedAtLimit,
            skillVersions: skill.versions,
            usage: usageOf("investigate", agentConfig.models.investigate, loop.usage, loop.usage.costUsd),
          };
        }, { onResult, onCall, replay: resume.replay });
      } catch (error) {
        throw toActivityFailure(error);
      }
    },

    /** 6. The cited explanation (smart model). Amounts are references; the workflow fills them in. */
    async explain(input: { question: string; scope: Scope; evidence: Evidence[]; findings: DataFindings; notes: string; feedback?: string }) {
      try {
        const skill = await skills(["focus-cost-analysis", "finops-recommendation-policy", "untrusted-content"]);
        const { output, usage, response } = await withHeartbeat((abortSignal, beat) =>
          (beat(emptyProgress("Writing the answer")),
          generateText({
            ...MODEL_CALL,
            abortSignal,
            model: models[agentConfig.models.explain],
            system: `${EXPLAIN_SYSTEM}\n\n${skill.text}`,
            prompt: explainPrompt(input.question, input.scope, input.evidence, input.findings, input.notes, input.feedback),
            output: Output.object({ schema: ExplanationSchema }),
          })),
        );
        return {
          explanation: output as ExplanationOutput,
          skillVersions: skill.versions,
          usage: usageOf(input.feedback ? "explain (again)" : "explain", agentConfig.models.explain, usage, gatewayCostUsd(response.headers)),
        };
      } catch (error) {
        throw toActivityFailure(error);
      }
    },

    /** Owners for application keys, from the owners table (not the model). */
    async lookupOwners(input: { applications: string[] }) {
      return withToolbox(async (t) => {
        const owners: Record<string, { team: string; contact: string }> = {};
        for (const application of [...new Set(input.applications)]) {
          const [row] = rows(await call(t, "finops-read:get_owners", { application }));
          if (row) owners[application] = { team: String(row.team), contact: String(row.contact) };
        }
        return { owners };
      });
    },

    /** 7. Waste scans with the configured thresholds, and the saving of each candidate (deterministic). */
    async wasteScan(input: { scope: Scope; checks: WasteCheck[]; nextRef: number }) {
      return withToolbox(async (t) => {
        const { waste } = agentConfig;
        const end = input.scope.current.end;
        const start = addDays(end, -(waste.windowDays - 1));
        const project = input.scope.filters.find((f) => f.dimension === "sub_account")?.value ?? "";
        const evidence: Evidence[] = [];
        const candidates: WasteCandidate[] = [];
        const ref = () => `E${input.nextRef + evidence.length}`;
        const run = async (tool: string, args: Record<string, unknown>) => {
          const result = await call(t, `finops-read:${tool}`, args);
          const e = evidenceOf(ref(), `finops-read:${tool}`, args, result);
          evidence.push(e);
          return { rows: rows(result), ref: e.ref };
        };
        const tagTeam = (tags: unknown) => (tags && typeof tags === "object" ? ((tags as Record<string, string>).team ?? undefined) : undefined);
        const found: Array<{ type: RecommendationType; row: Record<string, unknown>; ref: string; why: string }> = [];
        if (input.checks.includes("idle")) {
          const r = await run("find_idle_resources", { start, end, max_gpu_pct: waste.idle.maxGpuPct, max_cpu_pct: waste.idle.maxCpuPct, min_days: waste.idle.minDays, min_daily_cost: waste.idle.minDailyCost, sub_account: project });
          for (const row of r.rows) found.push({ type: "stop_idle", row, ref: r.ref, why: `${row.has_gpu ? "GPU" : "CPU"} utilization under ${row.has_gpu ? waste.idle.maxGpuPct : waste.idle.maxCpuPct}% every day since ${row.idle_since} (${row.idle_days} days), still billed about $${row.avg_daily_cost} a day` });
        }
        if (input.checks.includes("weekend")) {
          const r = await run("find_weekend_idle", { start, end, max_cpu_pct: waste.weekend.maxCpuPct, min_daily_cost: waste.weekend.minDailyCost, sub_account: project });
          for (const row of r.rows) found.push({ type: "schedule_hours", row, ref: r.ref, why: `CPU under ${waste.weekend.maxCpuPct}% on all ${row.weekend_days} weekend days in the last ${waste.windowDays}, ${row.weekday_avg_cpu}% on weekdays` });
        }
        if (input.checks.includes("rightsize")) {
          const r = await run("find_rightsizing", { start, end, max_p95_pct: waste.rightsize.maxP95Pct, min_days: waste.rightsize.minDays, sub_account: project });
          for (const row of r.rows) found.push({ type: "rightsize", row, ref: r.ref, why: `p95 CPU at most ${row.max_p95_cpu}% on each of the last ${row.days} days; ${row.current_sku} → ${row.smaller_sku}` });
        }
        for (const f of found) {
          const resourceId = String(f.row.resource_id);
          const saving = await run("estimate_savings", { resource_id: resourceId, action: f.type, as_of: end });
          const [s] = saving.rows;
          candidates.push({
            type: f.type,
            resourceId,
            resourceName: String(f.row.name),
            subAccountId: String(f.row.sub_account_id),
            ...(tagTeam(f.row.tags) ? { team: tagTeam(f.row.tags) } : {}),
            monthlySavingCents: toCents(s?.monthly_saving),
            ...(f.type === "rightsize" && s?.current_sku && s?.smaller_sku ? { change: { from: String(s.current_sku), to: String(s.smaller_sku) } } : {}),
            basis: String(s?.basis ?? ""),
            rationale: `${f.why} [${f.ref}]; saving per estimate_savings [${saving.ref}].`,
            evidenceRefs: [f.ref, saving.ref],
          });
        }
        return { evidence, candidates, window: { start, end, days: days({ start, end }) } };
      });
    },

    /**
     * M6: one pull request in the pinned repository carrying the approved changes as
     * finops/changes/<case>.yaml. Idempotent: a retry finds its branch at the same commit, push_files
     * returns the same commit, and create_pull_request returns the open one.
     */
    async openChangeRequest(input: ChangeRequestInput) {
      const ids = input.recommendations.filter((r) => r.status === "approved").map((r) => r.id ?? 0);
      if (ids.length === 0) throw ApplicationFailure.nonRetryable("nothing approved: no change request to open", "InvalidInput");
      const branch = changeBranch(input.caseId);
      const path = changePath(input.caseId);
      return withToolbox(async (t) => {
        const json = <T>(ref: string, result: McpCallResult): T => {
          if (result.isError) throw new Error(`${ref}: ${resultText(result, 500)}`);
          return (result.structuredContent as T | undefined) ?? (JSON.parse(resultText(result, 1_000_000)) as T);
        };
        const { sha } = json<{ sha: string }>("github:get_main_sha", await call(t, "github:get_main_sha", {}));
        const created = await call(t, "github:create_branch", { branch, sha, resetIfNoOpenPr: true });
        // A retry after the push finds the branch already at its own commit: carry on.
        if (created.isError && !/already exists at \S+, not /.test(resultText(created, 1_000))) json("github:create_branch", created);
        json("github:push_files", await call(t, "github:push_files", { branch, baseSha: sha, message: `FinOps: approved cost changes from ${input.caseId}`, files: [{ path, content: changeFile(input) }] }));
        const pr = changePullRequest(input);
        const opened = json<{ number: number; url: string }>("github:create_pull_request", await call(t, "github:create_pull_request", { head: branch, title: pr.title, body: pr.body, labels: pr.labels }));
        return { opened: true as const, number: opened.number, url: opened.url, branch, path, recommendationIds: ids };
      }, {}, ["github"]);
    },

    /** Write tools: called only by the workflow. */
    async recordAnswer(input: { caseId: string; seq: number; question: string; status: string; answer: unknown; runId: string }) {
      return withToolbox(async (t) => ({
        answerId: Number(rows(await call(t, "finops-write:record_answer", { case_id: input.caseId, seq: input.seq, question: input.question, status: input.status, answer: JSON.stringify(input.answer), run_id: input.runId }))[0]?.answer_id ?? 0),
      }));
    },

    async recordRecommendation(input: { caseId: string; candidate: WasteCandidate; runId: string }) {
      const c = input.candidate;
      return withToolbox(async (t) => ({
        recommendationId: Number(
          rows(
            await call(t, "finops-write:record_recommendation", {
              case_id: input.caseId,
              type: c.type,
              resource_id: c.resourceId,
              rationale: c.rationale,
              monthly_saving: (c.monthlySavingCents / 100).toFixed(2),
              evidence_refs: c.evidenceRefs.join(","),
              run_id: input.runId,
            }),
          )[0]?.recommendation_id ?? 0,
        ),
      }));
    },

    async setRecommendationStatus(input: { recommendationId: number; status: "approved" | "rejected" | "expired"; decidedBy: string }) {
      return withToolbox(async (t) => ({
        updated: rows(await call(t, "finops-write:set_recommendation_status", { recommendation_id: input.recommendationId, status: input.status, decided_by: input.decidedBy })).length,
      }));
    },
  };
}

export type Activities = ReturnType<typeof createActivities>;
