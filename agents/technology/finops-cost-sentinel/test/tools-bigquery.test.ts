// M6: finops-read on our own Cloud Billing export in BigQuery. There is no BigQuery to run it
// against here, so these checks are static: the BigQuery tools are the same tools (names,
// parameters, descriptions) as the Postgres ones the agent is tested on, every parameter reaches its
// statement, nothing writes, and every check the Postgres tools make is made here too.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";

const repo = join(dirname(fileURLToPath(import.meta.url)), "../../../..");
interface Doc {
  kind: string;
  name: string;
  type: string;
  source?: string;
  project?: string;
  description?: string;
  parameters?: Array<{ name: string; type: string; description: string }>;
  statement?: string;
}
const load = (path: string): Doc[] => parseAllDocuments(readFileSync(join(repo, path), "utf8")).map((d) => d.toJS() as Doc);
const pg = load("platform/mcp/finops-read/tools.yaml").filter((d) => d.kind === "tool");
const bqDocs = load("platform/mcp/finops-read/bigquery/tools.yaml");
const bq = bqDocs.filter((d) => d.kind === "tool");
const setup = readFileSync(join(repo, "platform/mcp/finops-read/bigquery/setup.sql"), "utf8");

describe("finops-read on BigQuery", () => {
  it("offers exactly the Postgres tools, with the same parameters, so the agent needs no change", () => {
    expect(bq.map((t) => t.name)).toEqual(pg.map((t) => t.name));
    for (const t of bq) {
      const twin = pg.find((p) => p.name === t.name)!;
      expect(t.parameters, t.name).toEqual(twin.parameters);
      expect(t.description, t.name).toContain(twin.description);
      expect(t).toMatchObject({ type: "bigquery-sql", source: "finops" });
    }
  });

  it("connects through one BigQuery source named in the environment, with no key in the config", () => {
    const sources = bqDocs.filter((d) => d.kind === "source");
    expect(sources).toEqual([{ kind: "source", name: "finops", type: "bigquery", project: "${FINOPS_BQ_PROJECT}" }]);
  });

  it("uses every declared parameter as a named query parameter, and writes nothing", () => {
    for (const t of bq) {
      for (const p of t.parameters ?? []) expect(t.statement, `${t.name} @${p.name}`).toMatch(new RegExp(`@${p.name}\\b`));
      expect(t.statement, t.name).not.toMatch(/\b(INSERT|UPDATE|DELETE|MERGE|TRUNCATE|DROP|ALTER|CREATE|GRANT)\b/i);
      expect(t.statement, t.name).not.toMatch(/\$\d/); // no Postgres placeholders left behind
    }
  });

  it("makes the same governed checks before reading the bill", () => {
    const stmt = (name: string) => bq.find((t) => t.name === name)!.statement!;
    expect(stmt("compare_periods")).toMatch(/finops\.check_metric\(@cost_metric\)/);
    for (const d of ["@dimension", "@filter1_dimension", "@filter2_dimension"]) expect(stmt("compare_periods")).toContain(`finops.check_dimension(${d})`);
    expect(stmt("compare_periods")).toMatch(/finops\.check_period\(DATE\(@current_start\), DATE\(@current_end\)\)/);
    expect(stmt("daily_cost")).toMatch(/finops\.check_period/);
    expect(stmt("top_resources")).toMatch(/LEAST\(@limit, 50\)/);
    expect(stmt("estimate_savings")).toMatch(/finops\.check_action\(@action\)/);
    for (const fn of ["check_dimension", "check_metric", "check_period", "check_action", "dimension_key"]) expect(setup).toContain(`finops.${fn}\``);
  });

  it("builds the bill's views from the export: credits as their own rows, every amount rounded to the cent", () => {
    expect(setup).toMatch(/CREATE OR REPLACE VIEW `\{\{PROJECT\}\}\.finops\.costs`/);
    expect(setup).toMatch(/'Credit' AS charge_category/);
    expect(setup.match(/ROUND\(CAST\(.+? AS NUMERIC\), 2\)/g)?.length).toBe(5); // list, billed and effective cost on lines; billed and effective on credits
    expect(setup).toMatch(/IFNULL\(JSON_VALUE\(tags, '\$\.application'\), '\(untagged\)'\)/);
    expect(setup).toContain("{{EXPORT_TABLE}}");
  });

  it("says plainly which tools have nothing to work with on the export", () => {
    for (const name of ["get_utilization", "find_idle_resources", "find_weekend_idle", "find_rightsizing", "get_commitments"]) {
      const t = bq.find((x) => x.name === name)!;
      expect(t.description, name).toMatch(/^Not in the Cloud Billing export/);
      expect(t.statement, name).toMatch(/WHERE FALSE/);
    }
  });
});
