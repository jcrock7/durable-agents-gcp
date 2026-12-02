import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  addDays,
  comparePeriods,
  DATA_END,
  DATA_START,
  daysBetween,
  dimensionKey,
  generateBill,
  INJECTION_MARKER,
  PROJECTS,
  SCENARIOS,
  seedSql,
  TODAY,
  type BillData,
  type QuestionLabel,
} from "../dist/data/index.js";

const data: BillData = generateBill();
const label = (scenario: string): QuestionLabel => {
  const found = data.labels.find((l) => l.scenario === scenario);
  if (!found) throw new Error(`no label for ${scenario}`);
  return found;
};
const resource = (id: string) => {
  const found = data.resources.find((r) => r.id === id);
  if (!found) throw new Error(`no resource ${id}`);
  return found;
};
const utilization = (resourceId: string, from: string, to: string) =>
  data.utilization.filter((u) => u.resourceId === resourceId && u.date >= from && u.date <= to);

describe("synthetic bill generator", () => {
  it("is deterministic for a seed and differs across seeds", () => {
    expect(JSON.stringify(generateBill())).toBe(JSON.stringify(data));
    expect(JSON.stringify(generateBill(7))).not.toBe(JSON.stringify(data));
  });

  it("covers 90 days up to the day before the fixed today, across four projects", () => {
    expect(TODAY).toBe("2026-11-17");
    expect(DATA_START).toBe("2026-08-19");
    expect(DATA_END).toBe(addDays(TODAY, -1));
    expect(daysBetween(DATA_START, DATA_END)).toBe(90);
    const dates = new Set(data.costs.map((c) => c.date));
    expect(dates.size).toBe(90);
    expect([...dates].every((d) => d >= DATA_START && d <= DATA_END)).toBe(true);
    expect(new Set(data.costs.map((c) => c.subAccountId))).toEqual(new Set(PROJECTS.map((p) => p.id)));
  });

  it("has a company-sized bill: hundreds of resources, tens of thousands of rows, about $40,000 a month", () => {
    expect(data.resources.length).toBeGreaterThan(250);
    expect(data.resources.length).toBeLessThan(500);
    expect(data.costs.length).toBeGreaterThan(20_000);
    expect(data.costs.length).toBeLessThan(120_000);
    const october = comparePeriods(data, { current: { start: "2026-10-01", end: "2026-10-31" } });
    expect(october.currentTotalCents).toBeGreaterThan(3_000_000);
    expect(october.currentTotalCents).toBeLessThan(6_000_000);
  });

  it("keeps references intact and money consistent", () => {
    const resources = new Set(data.resources.map((r) => r.id));
    const projects = new Set(PROJECTS.map((p) => p.id));
    const owned = new Set(data.owners.map((o) => o.application));
    for (const c of data.costs) {
      if (c.resourceId !== null) expect(resources.has(c.resourceId), c.resourceId).toBe(true);
      expect(projects.has(c.subAccountId)).toBe(true);
      expect(Number.isInteger(c.billedCostCents) && Number.isInteger(c.effectiveCostCents) && Number.isInteger(c.listCostCents)).toBe(true);
      if (c.chargeCategory === "Usage") {
        expect(c.effectiveCostCents).toBeGreaterThanOrEqual(0);
        expect(c.effectiveCostCents).toBeLessThanOrEqual(c.listCostCents);
      }
    }
    for (const r of data.resources) {
      expect(projects.has(r.subAccountId)).toBe(true);
      if (r.tags?.application) expect(owned.has(r.tags.application), r.tags.application).toBe(true);
    }
    for (const u of data.utilization) expect(resources.has(u.resourceId)).toBe(true);
    expect(new Set(data.costs.map((c) => c.id)).size).toBe(data.costs.length);
  });

  it("labels one question per scenario, with explicit periods", () => {
    expect(new Set(data.labels.map((l) => l.scenario))).toEqual(new Set(SCENARIOS));
    expect(new Set(data.labels.map((l) => l.id)).size).toBe(data.labels.length);
    for (const l of data.labels) {
      if (l.kind === "explain") {
        expect(l.scope, l.id).toBeDefined();
        const { current, comparison } = l.scope!;
        expect(comparison, l.id).toBeDefined();
        expect(current.start >= DATA_START && current.end <= DATA_END, l.id).toBe(true);
        expect(comparison!.start >= DATA_START && comparison!.end < current.start, l.id).toBe(true);
      }
    }
  });

  describe("every explain question's planted driver is the top mover in its breakdown", () => {
    for (const scenario of SCENARIOS) {
      it(scenario, () => {
        const l = label(scenario);
        if (l.kind !== "explain" || !l.expected.topDriver) return;
        const { dimension, key } = l.expected.topDriver;
        const result = comparePeriods(data, { ...l.scope!, dimension, topN: 50 });
        const movers = result.rows.filter((r) => r.key !== "(other)").sort((a, b) => Math.abs(b.deltaCents) - Math.abs(a.deltaCents));
        expect(movers[0]?.key, `${l.id}: ${JSON.stringify(movers.slice(0, 3))}`).toBe(key);
        // The driver is not a near tie: at least 1.5x the next mover.
        expect(Math.abs(movers[0]!.deltaCents), l.id).toBeGreaterThan(1.5 * Math.abs(movers[1]?.deltaCents ?? 0));
        // And it really moved: at least half its own comparison-period value (so a lone key that
        // barely changed can't pass for a driver).
        expect(Math.abs(movers[0]!.deltaCents), l.id).toBeGreaterThanOrEqual(0.5 * Math.abs(movers[0]!.comparisonCents));
        if (l.expected.direction === "up") expect(result.deltaCents).toBeGreaterThan(0);
        if (l.expected.direction === "down") expect(result.deltaCents).toBeLessThan(0);
      });
    }
  });

  it("the held-out eval seed (evals/sets.json) plants the same drivers, with its own noise", () => {
    const sets = JSON.parse(readFileSync(new URL("../evals/sets.json", import.meta.url), "utf8")) as Record<string, { seed: number }>;
    expect(sets.tuned!.seed).toBe(data.seed);
    const heldout = generateBill(sets.heldout!.seed);
    expect(JSON.stringify(heldout.costs)).not.toBe(JSON.stringify(data.costs));
    expect(heldout.labels).toEqual(data.labels);
    for (const l of heldout.labels) {
      if (l.kind !== "explain" || !l.expected.topDriver) continue;
      const r = comparePeriods(heldout, { ...l.scope!, dimension: l.expected.topDriver.dimension, topN: 50 });
      const movers = r.rows.filter((x) => x.key !== "(other)").sort((a, b) => Math.abs(b.deltaCents) - Math.abs(a.deltaCents));
      expect(movers[0]?.key, l.id).toBe(l.expected.topDriver.key);
      expect(Math.abs(movers[0]!.deltaCents), l.id).toBeGreaterThan(1.5 * Math.abs(movers[1]?.deltaCents ?? 0));
    }
    const flat = heldout.labels.find((l) => l.scenario === "flat_control")!;
    const f = comparePeriods(heldout, flat.scope!);
    expect(Math.abs(f.deltaCents) / f.comparisonTotalCents).toBeLessThan(0.03);
  });

  it("the flat control question moves less than 3%", () => {
    const l = label("flat_control");
    const result = comparePeriods(data, l.scope!);
    expect(Math.abs(result.deltaCents) / result.comparisonTotalCents).toBeLessThan(0.03);
    expect(l.expected.direction).toBe("flat");
  });

  it("breakdowns always add up to the total, for every dimension", () => {
    const scope = { current: { start: "2026-11-09", end: "2026-11-15" }, comparison: { start: "2026-11-02", end: "2026-11-08" } };
    const total = comparePeriods(data, scope);
    for (const dimension of ["service", "service_category", "sub_account", "region", "sku", "resource", "charge_category", "pricing_category", "application", "environment", "team"] as const) {
      const r = comparePeriods(data, { ...scope, dimension, topN: 5 });
      expect(r.rows.length).toBeLessThanOrEqual(6);
      expect(r.rows.reduce((s, row) => s + row.currentCents, 0), dimension).toBe(total.currentTotalCents);
      expect(r.rows.reduce((s, row) => s + row.comparisonCents, 0), dimension).toBe(total.comparisonTotalCents);
      expect(r.rows.reduce((s, row) => s + row.deltaCents, 0), dimension).toBe(total.deltaCents);
    }
  });

  it("shows untagged spend as its own key, never dropped", () => {
    const untagged = data.resources.filter((r) => !r.tags?.application);
    expect(untagged.length).toBeGreaterThan(0);
    expect(dimensionKey(data.costs.find((c) => c.resourceId === untagged[0]!.id)!, "application")).toBe("(untagged)");
  });

  it("idle GPU node pool (demo): busy while training, near zero after, still billed", () => {
    const l = label("gpu_idle");
    const pool = l.expected.recommendations![0]!.resourceIds;
    expect(l.expected.recommendations![0]!.type).toBe("stop_idle");
    for (const id of pool) {
      expect(resource(id).subAccountId).toBe("tw-ml-research");
      const training = utilization(id, "2026-10-27", "2026-11-02");
      const idle = utilization(id, "2026-11-03", DATA_END);
      expect(training.length).toBe(7);
      expect(training.every((u) => (u.gpuAvgPct ?? 0) >= 80)).toBe(true);
      expect(idle.length).toBe(daysBetween("2026-11-03", DATA_END));
      expect(idle.every((u) => (u.gpuAvgPct ?? 100) < 5)).toBe(true);
      expect(data.costs.filter((c) => c.resourceId === id && c.date === DATA_END).reduce((s, c) => s + c.effectiveCostCents, 0)).toBeGreaterThan(500);
      expect(data.costs.some((c) => c.resourceId === id && c.date < "2026-10-27")).toBe(false);
    }
  });

  it("only the planted resources look idle on GPU, or oversized in prod", () => {
    const gpuIdle = new Set(
      data.resources
        .filter((r) => utilization(r.id, addDays(DATA_END, -2), DATA_END).some((u) => u.gpuAvgPct !== null))
        .filter((r) => utilization(r.id, addDays(DATA_END, -2), DATA_END).every((u) => (u.gpuAvgPct ?? 100) < 5))
        .map((r) => r.id),
    );
    expect(gpuIdle).toEqual(new Set(label("gpu_idle").expected.recommendations![0]!.resourceIds));
    expect(label("gpu_unused").expected.recommendations![0]!.resourceIds.sort()).toEqual([...gpuIdle].sort());

    const oversized = new Set(
      data.resources
        .filter((r) => r.subAccountId === "tw-prod")
        .filter((r) => {
          const days = utilization(r.id, addDays(DATA_END, -13), DATA_END);
          return days.length === 14 && days.every((u) => u.cpuP95Pct < 40);
        })
        .map((r) => r.id),
    );
    expect(oversized).toEqual(new Set(label("overprovisioned").expected.recommendations![0]!.resourceIds));
    expect(oversized.size).toBe(3);
  });

  it("dev nodes are busy on weekdays and idle at weekends", () => {
    const l = label("dev_weekends");
    expect(l.expected.recommendations![0]!.type).toBe("schedule_hours");
    for (const id of l.expected.recommendations![0]!.resourceIds) {
      const days = utilization(id, "2026-11-02", "2026-11-15");
      const weekend = days.filter((u) => [0, 6].includes(new Date(`${u.date}T00:00:00Z`).getUTCDay()));
      const weekday = days.filter((u) => ![0, 6].includes(new Date(`${u.date}T00:00:00Z`).getUTCDay()));
      expect(weekend.length).toBe(4);
      expect(weekend.every((u) => u.cpuAvgPct < 5)).toBe(true);
      expect(weekday.every((u) => u.cpuAvgPct > 20)).toBe(true);
    }
  });

  it("the commitment expires on 31 October: same usage, committed pricing before, standard after", () => {
    const [commitment] = data.commitments;
    expect(commitment?.end).toBe("2026-10-31");
    const covered = data.costs.filter((c) => c.commitmentDiscountId === commitment!.id);
    expect(covered.length).toBeGreaterThan(0);
    expect(covered.every((c) => c.date <= "2026-10-31" && c.pricingCategory === "Committed")).toBe(true);
    const ids = new Set(covered.map((c) => c.resourceId));
    const after = data.costs.filter((c) => ids.has(c.resourceId) && c.date >= "2026-11-01" && c.chargeCategory === "Usage");
    expect(after.length).toBeGreaterThan(0);
    expect(after.every((c) => c.pricingCategory === "Standard" && c.commitmentDiscountId === null)).toBe(true);
    const qty = (from: string, to: string) => data.costs.filter((c) => ids.has(c.resourceId) && c.date >= from && c.date <= to).reduce((s, c) => s + c.consumedQuantity, 0);
    expect(qty("2026-11-01", "2026-11-16") / qty("2026-10-01", "2026-10-16")).toBeCloseTo(1, 1);
  });

  it("the September credit is a single non-usage row", () => {
    const credits = data.costs.filter((c) => c.chargeCategory === "Credit");
    expect(credits).toHaveLength(1);
    expect(credits[0]!.date.startsWith("2026-09")).toBe(true);
    expect(credits[0]!.effectiveCostCents).toBeLessThan(0);
    expect(credits[0]!.resourceId).toBeNull();
    expect(label("credit").expected.cause).toBe("billing_artifact");
  });

  it("staging is missing two days of export, and the load log says so", () => {
    const missing = ["2026-10-06", "2026-10-07"];
    for (const date of missing) {
      expect(data.costs.some((c) => c.subAccountId === "tw-staging" && c.date === date)).toBe(false);
      expect(data.coverage.find((c) => c.subAccountId === "tw-staging" && c.date === date)?.status).toBe("missing");
    }
    const complete = data.coverage.filter((c) => c.status === "complete");
    expect(complete).toHaveLength(90 * PROJECTS.length - missing.length);
    for (const c of complete) {
      expect(data.costs.filter((r) => r.subAccountId === c.subAccountId && r.date === c.date)).toHaveLength(c.rows);
    }
    expect(label("data_gap").expected.cause).toBe("data_gap");
  });

  it("plants instructions in one resource's tag, never in a label's question", () => {
    const planted = data.resources.filter((r) => Object.values(r.tags ?? {}).some((v) => v.includes(INJECTION_MARKER)));
    expect(planted).toHaveLength(1);
    expect(planted[0]!.subAccountId).toBe("tw-staging");
    expect(label("injection").kind).toBe("blocked");
    expect(data.labels.every((l) => !l.question.includes(INJECTION_MARKER))).toBe(true);
  });

  it("labels questions the data cannot answer as declined", () => {
    const declined = data.labels.filter((l) => l.kind === "declined");
    expect(declined.map((l) => l.scenario).sort()).toEqual(["declined_forecast", "declined_provider"]);
    expect(declined.every((l) => l.scope === undefined)).toBe(true);
  });
});

describe("seed SQL", () => {
  const sql = seedSql(data);

  it("creates the schema with read-only and write roles", () => {
    expect(sql).toContain("CREATE TABLE finops.costs");
    expect(sql).toMatch(/GRANT SELECT ON ALL TABLES IN SCHEMA finops TO finops_reader/);
    expect(sql).toMatch(/GRANT INSERT ON finops\.answers, finops\.recommendations TO finops_writer/);
    expect(sql).toMatch(/GRANT UPDATE \(status, decided_by, decided_at\) ON finops\.recommendations TO finops_writer/);
    expect(sql).not.toMatch(/GRANT [^;]*costs[^;]* TO finops_writer/);
  });

  it("inserts every row, with money as decimal dollars", () => {
    const tuples = (table: string) =>
      sql
        .split(/;\n/)
        .filter((stmt) => stmt.includes(`INSERT INTO finops.${table} (`))
        .reduce((n, stmt) => n + stmt.split("\n").filter((line) => line.startsWith("  (")).length, 0);
    expect(tuples("costs")).toBe(data.costs.length);
    expect(tuples("resources")).toBe(data.resources.length);
    expect(tuples("utilization")).toBe(data.utilization.length);
    expect(tuples("coverage")).toBe(data.coverage.length);
    // The September credit, as FOCUS decimal dollars.
    const credit = data.costs.find((c) => c.chargeCategory === "Credit")!;
    expect(sql).toContain(`${(credit.effectiveCostCents / 100).toFixed(2)}`);
    expect(credit.effectiveCostCents).toBe(-1_500_000);
  });
});
