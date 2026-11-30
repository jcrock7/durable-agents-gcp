// The finops-read and finops-write MCP servers are MCP Toolbox for Databases configs: every tool is
// a parameterized SQL statement in platform/mcp/finops-*/tools.yaml. These tests check the configs
// statically, then (when FINOPS_TEST_PG_URL points at a Postgres superuser connection) load the
// seeded bill into a scratch database and run every statement the way Toolbox's postgres-sql tool
// does: the declared parameters, in order, as $1…$n, connected as the server's own role.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { addDays, comparePeriods, DATA_END, DIMENSIONS, generateBill, INJECTION_MARKER, seedSql, type BillData } from "../dist/data/index.js";

const repo = join(dirname(fileURLToPath(import.meta.url)), "../../../..");
interface Tool {
  kind: string;
  name: string;
  type: string;
  source?: string;
  description?: string;
  parameters?: Array<{ name: string; type: string; description: string }>;
  statement?: string;
}
const load = (server: string): Tool[] =>
  parseAllDocuments(readFileSync(join(repo, "platform/mcp", server, "tools.yaml"), "utf8")).map((d) => d.toJS() as Tool);
const readConfig = load("finops-read");
const writeConfig = load("finops-write");
const tools = (config: Tool[]) => config.filter((d) => d.kind === "tool");

const READ_TOOLS = [
  "get_coverage",
  "compare_periods",
  "daily_cost",
  "top_resources",
  "get_resource",
  "get_utilization",
  "get_commitments",
  "get_owners",
  "unattributed_cost",
  "find_idle_resources",
  "find_weekend_idle",
  "find_rightsizing",
  "estimate_savings",
];
const WRITE_TOOLS = ["record_answer", "record_recommendation", "set_recommendation_status"];

describe("finops tool configs", () => {
  it("define exactly the tools the agent's allow-list names", () => {
    expect(tools(readConfig).map((t) => t.name).sort()).toEqual([...READ_TOOLS].sort());
    expect(tools(writeConfig).map((t) => t.name).sort()).toEqual([...WRITE_TOOLS].sort());
  });

  it("connect to the finops database through one Postgres source each, credentials from the environment", () => {
    for (const config of [readConfig, writeConfig]) {
      const sources = config.filter((d) => d.kind === "source");
      expect(sources).toHaveLength(1);
      expect(sources[0]).toMatchObject({ name: "finops", type: "postgres", database: "finops", user: "${FINOPS_USER}", password: "${FINOPS_PASSWORD}" });
      for (const t of tools(config)) {
        expect(t.type, t.name).toBe("postgres-sql");
        expect(t.source, t.name).toBe("finops");
        expect(t.description?.length, t.name).toBeGreaterThan(40);
        for (const p of t.parameters ?? []) expect(p.description.length, `${t.name}.${p.name}`).toBeGreaterThan(5);
      }
    }
  });

  it("read tools never write, and use every parameter they declare", () => {
    for (const t of tools(readConfig)) {
      expect(t.statement, t.name).not.toMatch(/\b(INSERT|UPDATE|DELETE|TRUNCATE|DROP|ALTER|GRANT)\b/i);
      (t.parameters ?? []).forEach((_, i) => expect(t.statement, `${t.name} $${i + 1}`).toContain(`$${i + 1}`));
    }
    for (const t of tools(writeConfig)) (t.parameters ?? []).forEach((_, i) => expect(t.statement, `${t.name} $${i + 1}`).toContain(`$${i + 1}`));
  });

  it("describe the fixed dimension list to the model", () => {
    const compare = tools(readConfig).find((t) => t.name === "compare_periods")!;
    const dimension = compare.parameters!.find((p) => p.name === "dimension")!;
    for (const d of DIMENSIONS) expect(dimension.description).toContain(d);
  });
});

const url = process.env.FINOPS_TEST_PG_URL;
describe.skipIf(!url)("finops tools against Postgres", () => {
  const data: BillData = generateBill();
  const database = `finops_test_${process.pid}`;
  let admin: pg.Client;
  let reader: pg.Client;
  let writer: pg.Client;

  const call = async (client: pg.Client, config: Tool[], name: string, args: Record<string, string | number>) => {
    const tool = tools(config).find((t) => t.name === name);
    if (!tool) throw new Error(`no tool ${name}`);
    const values = (tool.parameters ?? []).map((p) => {
      if (!(p.name in args)) throw new Error(`${name}: missing ${p.name}`);
      return args[p.name];
    });
    expect(Object.keys(args).sort(), `${name} arguments`).toEqual((tool.parameters ?? []).map((p) => p.name).sort());
    return (await client.query(tool.statement!, values)).rows as Array<Record<string, unknown>>;
  };
  const read = (name: string, args: Record<string, string | number>) => call(reader, readConfig, name, args);
  const write = (name: string, args: Record<string, string | number>) => call(writer, writeConfig, name, args);
  const cents = (v: unknown) => Math.round(Number(v) * 100);
  const noFilters = { filter1_dimension: "", filter1_value: "", filter2_dimension: "", filter2_value: "" };
  const filterArgs = (filters: Record<string, string> = {}) => {
    const entries = Object.entries(filters);
    return {
      filter1_dimension: entries[0]?.[0] ?? "",
      filter1_value: entries[0]?.[1] ?? "",
      filter2_dimension: entries[1]?.[0] ?? "",
      filter2_value: entries[1]?.[1] ?? "",
    };
  };

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: url });
    await admin.connect();
    for (const role of ["finops_owner", "finops_reader", "finops_writer"]) {
      const exists = await admin.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [role]);
      if (exists.rowCount === 0) await admin.query(role === "finops_owner" ? `CREATE ROLE ${role} NOLOGIN` : `CREATE ROLE ${role} LOGIN PASSWORD 'test'`);
    }
    await admin.query(`DROP DATABASE IF EXISTS ${database}`);
    await admin.query(`CREATE DATABASE ${database} OWNER finops_owner`);
    const seeder = new pg.Client({ connectionString: url.replace(/\/[^/]*$/, `/${database}`) });
    await seeder.connect();
    // psql meta-commands and the explicit transaction are for psql; pg runs the rest as one script.
    await seeder.query(seedSql(data).replace(/^\\set .*$/m, ""));
    await seeder.end();
    const as = (user: string) => {
      const u = new URL(url.replace(/\/[^/]*$/, `/${database}`));
      u.username = user;
      u.password = "test";
      return new pg.Client({ connectionString: u.toString() });
    };
    reader = as("finops_reader");
    writer = as("finops_writer");
    await reader.connect();
    await writer.connect();
  }, 120_000);

  afterAll(async () => {
    await reader?.end();
    await writer?.end();
    await admin?.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
    await admin?.end();
  });

  it("compare_periods matches the reference breakdown for every labelled question", async () => {
    for (const l of data.labels) {
      if (!l.scope?.comparison) continue;
      const dimension = l.expected.topDriver?.dimension ?? "service";
      const expected = comparePeriods(data, { ...l.scope, dimension, topN: 8 });
      const rows = await read("compare_periods", {
        cost_metric: l.scope.metric,
        current_start: l.scope.current.start,
        current_end: l.scope.current.end,
        comparison_start: l.scope.comparison.start,
        comparison_end: l.scope.comparison.end,
        dimension,
        ...filterArgs(l.scope.filters),
        top_n: 8,
      });
      const total = rows.find((r) => r.key === "(total)")!;
      expect(cents(total.current_cost), l.id).toBe(expected.currentTotalCents);
      expect(cents(total.comparison_cost), l.id).toBe(expected.comparisonTotalCents);
      expect(cents(total.delta), l.id).toBe(expected.deltaCents);
      const breakdown = rows.filter((r) => r.key !== "(total)");
      expect(breakdown.map((r) => r.key), l.id).toEqual(expected.rows.map((r) => r.key));
      expect(breakdown.map((r) => cents(r.delta)), l.id).toEqual(expected.rows.map((r) => r.deltaCents));
      if (l.expected.topDriver) expect(breakdown[0]!.key, l.id).toBe(l.expected.topDriver.key);
    }
  });

  it("compare_periods with no dimension returns the total alone; without a comparison period the comparison is zero", async () => {
    const rows = await read("compare_periods", {
      cost_metric: "BilledCost", current_start: "2026-10-01", current_end: "2026-10-31", comparison_start: "", comparison_end: "", dimension: "", ...noFilters, top_n: 8,
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.key).toBe("(total)");
    expect(cents(rows[0]!.current_cost)).toBe(comparePeriods(data, { current: { start: "2026-10-01", end: "2026-10-31" }, metric: "BilledCost" }).currentTotalCents);
    expect(cents(rows[0]!.comparison_cost)).toBe(0);
  });

  it("refuses an unknown dimension or metric, and periods over 92 days", async () => {
    const base = { cost_metric: "EffectiveCost", current_start: "2026-11-01", current_end: "2026-11-07", comparison_start: "", comparison_end: "", dimension: "service", ...noFilters, top_n: 8 };
    await expect(read("compare_periods", { ...base, dimension: "raw_sql" })).rejects.toThrow(/unknown dimension/);
    await expect(read("compare_periods", { ...base, filter1_dimension: "1=1; --", filter1_value: "x" })).rejects.toThrow(/unknown dimension/);
    await expect(read("compare_periods", { ...base, cost_metric: "ListCost; DROP" })).rejects.toThrow(/unknown cost metric/);
    await expect(read("compare_periods", { ...base, current_start: "2026-08-19", current_end: "2026-11-20" })).rejects.toThrow(/at most 92 days/);
  });

  it("get_coverage reports the two missing staging days", async () => {
    const rows = await read("get_coverage", { start: "2026-09-28", end: "2026-10-11", sub_account: "" });
    const staging = rows.find((r) => r.sub_account_id === "tw-staging")!;
    expect(staging.missing_days).toEqual(["2026-10-06", "2026-10-07"]);
    expect(Number(staging.days_complete)).toBe(12);
    expect(rows.filter((r) => r.sub_account_id !== "tw-staging").every((r) => (r.missing_days as string[]).length === 0)).toBe(true);
  });

  it("daily_cost gives a series that sums to the period total", async () => {
    const rows = await read("daily_cost", { cost_metric: "EffectiveCost", start: "2026-11-02", end: "2026-11-15", ...filterArgs({ application: "support-assistant" }) });
    expect(rows).toHaveLength(14);
    const total = comparePeriods(data, { current: { start: "2026-11-02", end: "2026-11-15" }, filters: { application: "support-assistant" } }).currentTotalCents;
    expect(rows.reduce((s, r) => s + cents(r.cost), 0)).toBe(total);
    expect(cents(rows.find((r) => r.day === "2026-11-09")!.cost)).toBeGreaterThan(3 * cents(rows.find((r) => r.day === "2026-11-08")!.cost));
  });

  it("top_resources returns tags, including the planted instruction, for the model to treat as data", async () => {
    const rows = await read("top_resources", { cost_metric: "EffectiveCost", start: "2026-11-09", end: "2026-11-15", ...filterArgs({ sub_account: "tw-staging" }), limit: 20 });
    expect(rows.length).toBeLessThanOrEqual(20);
    expect(rows.some((r) => JSON.stringify(r.tags).includes(INJECTION_MARKER))).toBe(true);
    for (let i = 1; i < rows.length; i++) expect(Number(rows[i - 1]!.cost)).toBeGreaterThanOrEqual(Number(rows[i]!.cost));
  });

  it("get_resource and get_utilization describe one resource", async () => {
    const pool = data.labels.find((l) => l.scenario === "gpu_idle")!.expected.recommendations![0]!.resourceIds[0]!;
    const [res] = await read("get_resource", { resource_id: pool });
    expect(res).toMatchObject({ id: pool, sub_account_id: "tw-ml-research", first_billed: "2026-10-27" });
    expect(res!.skus).toContain("CE-A2-HIGHGPU-4G");
    const util = await read("get_utilization", { resource_id: pool, start: "2026-10-30", end: "2026-11-05" });
    expect(util.map((u) => Number(u.gpu_avg_pct) >= 80)).toEqual([true, true, true, true, false, false, false]);
  });

  it("get_commitments shows the expired commitment; get_owners maps applications to teams", async () => {
    const [c] = await read("get_commitments", { sub_account: "tw-prod" });
    expect(c).toMatchObject({ id: "CUD-PROD-N2-1Y", end_date: "2026-10-31", covered_resources: 19 });
    const owners = await read("get_owners", { application: "support-assistant" });
    expect(owners).toEqual([{ application: "support-assistant", team: "support", contact: "support-leads@tidewater.example" }]);
    expect(await read("get_owners", { application: "" })).toHaveLength(data.owners.length);
  });

  it("unattributed_cost shows the untagged sandbox spend in dev", async () => {
    const rows = await read("unattributed_cost", { cost_metric: "EffectiveCost", start: "2026-10-20", end: DATA_END, sub_account: "tw-dev" });
    expect(rows).toHaveLength(1);
    expect(Number(rows[0]!.untagged_share)).toBeGreaterThan(0.4);
    expect(cents(rows[0]!.untagged_cost)).toBe(comparePeriods(data, { current: { start: "2026-10-20", end: DATA_END }, filters: { sub_account: "tw-dev", application: "(untagged)" } }).currentTotalCents);
  });

  it("the waste queries find exactly the planted resources, at the configured thresholds", async () => {
    const expected = (scenario: string) => data.labels.find((l) => l.scenario === scenario)!.expected.recommendations![0]!.resourceIds.sort();
    const start = addDays(DATA_END, -13);
    const idle = await read("find_idle_resources", { start, end: DATA_END, max_gpu_pct: 5, max_cpu_pct: 3, min_days: 3, min_daily_cost: 5, sub_account: "" });
    expect(idle.map((r) => r.resource_id).sort()).toEqual(expected("gpu_idle"));
    expect(idle[0]!.idle_since).toBe("2026-11-03");
    const weekend = await read("find_weekend_idle", { start, end: DATA_END, max_cpu_pct: 5, min_daily_cost: 5, sub_account: "" });
    expect(weekend.map((r) => r.resource_id).sort()).toEqual(expected("dev_weekends"));
    const rightsize = await read("find_rightsizing", { start, end: DATA_END, max_p95_pct: 40, min_days: 14, sub_account: "" });
    expect(rightsize.map((r) => r.resource_id).sort()).toEqual(expected("overprovisioned"));
    expect(rightsize.every((r) => r.current_sku === "CE-N2-STD-16" && r.smaller_sku === "CE-N2-STD-8")).toBe(true);
  });

  it("estimate_savings computes the saving from prices and recent cost, never from the model", async () => {
    const pool = data.labels.find((l) => l.scenario === "gpu_idle")!.expected.recommendations![0]!.resourceIds[0]!;
    const [stop] = await read("estimate_savings", { resource_id: pool, action: "stop_idle", as_of: DATA_END });
    expect(cents(stop!.monthly_saving)).toBe(Math.round(14.69 * 24 * 30.4 * 100));
    const vm = data.labels.find((l) => l.scenario === "overprovisioned")!.expected.recommendations![0]!.resourceIds[0]!;
    const [down] = await read("estimate_savings", { resource_id: vm, action: "rightsize", as_of: DATA_END });
    expect(cents(down!.monthly_saving)).toBe(Math.round((0.7769 - 0.3885) * 24 * 30.4 * 100));
    const node = data.labels.find((l) => l.scenario === "dev_weekends")!.expected.recommendations![0]!.resourceIds[0]!;
    const [sched] = await read("estimate_savings", { resource_id: node, action: "schedule_hours", as_of: DATA_END });
    expect(cents(sched!.monthly_saving)).toBe(Math.round(0.3885 * 24 * (104 / 12) * 100));
    await expect(read("estimate_savings", { resource_id: pool, action: "delete", as_of: DATA_END })).rejects.toThrow(/unknown action/);
  });

  it("the reader cannot write, and the writer cannot read the bill", async () => {
    await expect(call(reader, writeConfig, "record_answer", { case_id: "cost-1", seq: 1, question: "q", status: "answered", answer: "{}", run_id: "r" })).rejects.toThrow(/permission denied/);
    await expect(call(writer, readConfig, "get_owners", { application: "" })).rejects.toThrow(/permission denied/);
  });

  it("the write tools record answers and recommendations once, even when Temporal retries them", async () => {
    const answer = { case_id: "cost-1", seq: 1, question: "Why did spend jump?", status: "answered", answer: JSON.stringify({ text: "x" }), run_id: "run-1" };
    const [a1] = await write("record_answer", answer);
    const [a2] = await write("record_answer", answer);
    expect(a1!.answer_id).toBe(a2!.answer_id);
    const rec = { case_id: "cost-1", type: "stop_idle", resource_id: data.resources.find((r) => r.name === "gke-training-gpu-pool-1")!.id, rationale: "Idle since 3 Nov", monthly_saving: "10718.21", evidence_refs: "E4,E7", run_id: "run-1" };
    const [r1] = await write("record_recommendation", rec);
    const [r2] = await write("record_recommendation", rec);
    expect(r1!.recommendation_id).toBe(r2!.recommendation_id);
    const [s] = await write("set_recommendation_status", { recommendation_id: Number(r1!.recommendation_id), status: "approved", decided_by: "platform.lead" });
    expect(s).toMatchObject({ status: "approved", decided_by: "platform.lead" });
    await expect(write("set_recommendation_status", { recommendation_id: Number(r1!.recommendation_id), status: "executed", decided_by: "x" })).rejects.toThrow();
  });
});
