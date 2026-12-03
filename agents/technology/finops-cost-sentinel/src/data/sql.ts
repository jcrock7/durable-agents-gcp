import type { BillData } from "./model.js";

/**
 * The bill's schema, in its own schema `finops` of database `finops`. Run as a superuser (the load
 * script uses `kubectl exec` into the Postgres primary); tables are owned by `finops_owner`.
 * Column names are FOCUS 1.0 column names in snake_case (BilledCost → billed_cost). Money is
 * numeric US dollars, as FOCUS reports it.
 *
 * Roles (CloudNativePG managed roles, added with the MCP servers in M2):
 *   finops_owner   no login; owns the tables
 *   finops_reader  SELECT on everything                                 → MCP server finops-read
 *   finops_writer  INSERT on answers and recommendations, UPDATE of a
 *                  recommendation's status and decision only            → MCP server finops-write
 */
export const SCHEMA_SQL = `
SET ROLE finops_owner;
DROP SCHEMA IF EXISTS finops CASCADE;
CREATE SCHEMA finops;

CREATE TABLE finops.projects (
  id text PRIMARY KEY,
  name text NOT NULL,
  environment text NOT NULL
);

CREATE TABLE finops.sku_prices (
  sku_id text PRIMARY KEY,
  service_name text NOT NULL,
  service_category text NOT NULL,
  description text NOT NULL,
  pricing_unit text NOT NULL,
  list_unit_price numeric(12, 6) NOT NULL,
  smaller_sku_id text REFERENCES finops.sku_prices
);

CREATE TABLE finops.resources (
  id text PRIMARY KEY,
  name text NOT NULL,
  type text NOT NULL,
  sub_account_id text NOT NULL REFERENCES finops.projects,
  region_id text NOT NULL,
  tags jsonb,
  created_on date NOT NULL
);

-- One row per resource, SKU and day (FOCUS 1.0 columns used by the tools).
CREATE TABLE finops.costs (
  id text PRIMARY KEY,
  charge_period_start date NOT NULL,
  charge_period_end date NOT NULL,
  billing_currency text NOT NULL DEFAULT 'USD',
  sub_account_id text NOT NULL REFERENCES finops.projects,
  service_name text NOT NULL,
  service_category text NOT NULL,
  region_id text,
  sku_id text NOT NULL,
  charge_description text NOT NULL,
  charge_category text NOT NULL CHECK (charge_category IN ('Usage', 'Purchase', 'Tax', 'Credit', 'Adjustment')),
  pricing_category text CHECK (pricing_category IN ('Standard', 'Dynamic', 'Committed', 'Other')),
  resource_id text REFERENCES finops.resources,
  resource_name text,
  resource_type text,
  consumed_quantity numeric(18, 3) NOT NULL,
  consumed_unit text NOT NULL,
  list_cost numeric(14, 2) NOT NULL,
  billed_cost numeric(14, 2) NOT NULL,
  effective_cost numeric(14, 2) NOT NULL,
  commitment_discount_id text,
  tags jsonb
);
CREATE INDEX ON finops.costs (charge_period_start);
CREATE INDEX ON finops.costs (sub_account_id, charge_period_start);
CREATE INDEX ON finops.costs (resource_id);

CREATE TABLE finops.utilization (
  day date NOT NULL,
  resource_id text NOT NULL REFERENCES finops.resources,
  cpu_avg_pct numeric(5, 1) NOT NULL,
  cpu_p95_pct numeric(5, 1) NOT NULL,
  gpu_avg_pct numeric(5, 1),
  PRIMARY KEY (resource_id, day)
);

CREATE TABLE finops.commitments (
  id text PRIMARY KEY,
  name text NOT NULL,
  sub_account_id text NOT NULL REFERENCES finops.projects,
  start_date date NOT NULL,
  end_date date NOT NULL,
  discount_pct numeric(5, 2) NOT NULL,
  resource_ids text[] NOT NULL
);

CREATE TABLE finops.owners (
  application text PRIMARY KEY,
  team text NOT NULL,
  contact text NOT NULL
);

-- The billing export's load log: one row per project and day.
CREATE TABLE finops.coverage (
  day date NOT NULL,
  sub_account_id text NOT NULL REFERENCES finops.projects,
  status text NOT NULL CHECK (status IN ('complete', 'missing')),
  row_count int NOT NULL,
  loaded_at timestamptz,
  PRIMARY KEY (sub_account_id, day)
);

-- The governed definitions the finops-read tools share. The check functions are IMMUTABLE so that
-- Postgres evaluates them once, on the tool's arguments, before reading any row: a bad argument is
-- refused whether or not any row would match.
CREATE FUNCTION finops.check_dimension(dimension text) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE AS $fn$
BEGIN
  IF dimension = '' OR dimension IN ('service', 'service_category', 'sub_account', 'region', 'sku', 'resource',
                                     'charge_category', 'pricing_category', 'application', 'environment', 'team') THEN
    RETURN true;
  END IF;
  RAISE EXCEPTION 'unknown dimension %: use service, service_category, sub_account, region, sku, resource, charge_category, pricing_category, application, environment or team', quote_literal(dimension);
END $fn$;

CREATE FUNCTION finops.check_metric(metric text) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE AS $fn$
BEGIN
  IF metric IN ('EffectiveCost', 'BilledCost') THEN RETURN true; END IF;
  RAISE EXCEPTION 'unknown cost metric %: use EffectiveCost or BilledCost', quote_literal(metric);
END $fn$;

CREATE FUNCTION finops.check_period(start_date date, end_date date) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE AS $fn$
BEGIN
  IF end_date < start_date THEN RAISE EXCEPTION 'period ends (%) before it starts (%)', end_date, start_date; END IF;
  IF end_date - start_date + 1 > 92 THEN RAISE EXCEPTION 'a period may be at most 92 days; this one is % days', end_date - start_date + 1; END IF;
  RETURN true;
END $fn$;

CREATE FUNCTION finops.check_action(action text) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE AS $fn$
BEGIN
  IF action IN ('stop_idle', 'rightsize', 'schedule_hours') THEN RETURN true; END IF;
  RAISE EXCEPTION 'unknown action %: use stop_idle, rightsize or schedule_hours', quote_literal(action);
END $fn$;

-- A cost row's key in a dimension. Untagged and empty values get their own key, never dropped.
CREATE FUNCTION finops.dimension_key(c finops.costs, dimension text) RETURNS text
LANGUAGE sql STABLE AS $fn$
  SELECT CASE dimension
    WHEN 'service' THEN c.service_name
    WHEN 'service_category' THEN c.service_category
    WHEN 'sub_account' THEN c.sub_account_id
    WHEN 'region' THEN COALESCE(c.region_id, '(none)')
    WHEN 'sku' THEN c.sku_id
    WHEN 'resource' THEN COALESCE(c.resource_id, '(none)')
    WHEN 'charge_category' THEN c.charge_category
    WHEN 'pricing_category' THEN COALESCE(c.pricing_category, '(none)')
    WHEN 'application' THEN COALESCE(c.tags ->> 'application', '(untagged)')
    WHEN 'environment' THEN COALESCE(c.tags ->> 'environment', '(untagged)')
    WHEN 'team' THEN COALESCE(c.tags ->> 'team', '(untagged)')
  END
$fn$;

CREATE FUNCTION finops.cost(c finops.costs, metric text) RETURNS numeric
LANGUAGE sql STABLE AS $fn$
  SELECT CASE metric WHEN 'BilledCost' THEN c.billed_cost ELSE c.effective_cost END
$fn$;

-- What the agent writes, through finops-write only. Unique keys make a retried write a no-op.
CREATE TABLE finops.answers (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  case_id text NOT NULL,
  seq int NOT NULL,
  question text NOT NULL,
  status text NOT NULL,
  answer jsonb NOT NULL,
  run_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (case_id, seq)
);

CREATE TABLE finops.recommendations (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  case_id text NOT NULL,
  type text NOT NULL CHECK (type IN ('stop_idle', 'rightsize', 'schedule_hours')),
  resource_id text NOT NULL REFERENCES finops.resources,
  rationale text NOT NULL,
  monthly_saving numeric(14, 2) NOT NULL,
  evidence_refs text[] NOT NULL,
  status text NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed', 'approved', 'rejected', 'expired')),
  decided_by text,
  decided_at timestamptz,
  run_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (case_id, type, resource_id)
);

RESET ROLE;
GRANT USAGE ON SCHEMA finops TO finops_reader, finops_writer;
GRANT SELECT ON ALL TABLES IN SCHEMA finops TO finops_reader;
GRANT SELECT ON finops.answers, finops.recommendations TO finops_writer;
GRANT INSERT ON finops.answers, finops.recommendations TO finops_writer;
GRANT UPDATE (status, decided_by, decided_at) ON finops.recommendations TO finops_writer;
SET ROLE finops_owner;
`;

/** A value already in SQL form (numeric money, for example). */
interface Raw {
  raw: string;
}
type Value = string | number | boolean | null | string[] | Raw | Record<string, string>;

const money = (cents: number): Raw => ({ raw: (cents / 100).toFixed(2) });
const quote = (s: string) => `'${s.replace(/'/g, "''")}'`;

function literal(v: Value): string {
  if (v === null) return "NULL";
  if (typeof v === "number") return String(v);
  if (typeof v === "boolean") return v ? "TRUE" : "FALSE";
  if (typeof v === "string") return quote(v);
  if (Array.isArray(v)) return `ARRAY[${v.map(quote).join(", ")}]::text[]`;
  if ("raw" in v && typeof v.raw === "string" && Object.keys(v).length === 1) return v.raw;
  return `${quote(JSON.stringify(v))}::jsonb`;
}

function insert(table: string, columns: string[], rows: Value[][]): string {
  if (rows.length === 0) return "";
  const chunks: string[] = [];
  for (let i = 0; i < rows.length; i += 500) {
    const values = rows.slice(i, i + 500).map((row) => `  (${row.map(literal).join(", ")})`).join(",\n");
    chunks.push(`INSERT INTO finops.${table} (${columns.join(", ")}) VALUES\n${values};`);
  }
  return chunks.join("\n");
}

/** The whole bill as one SQL script: schema, grants and data, in a single transaction. */
export function seedSql(data: BillData): string {
  // A SKU's smaller size (foreign key) must be inserted before it.
  const ordered: Array<BillData["skus"][number]> = [];
  const placed = new Set<string>();
  while (ordered.length < data.skus.length) {
    for (const s of data.skus) {
      if (placed.has(s.id) || (s.smallerSkuId !== null && !placed.has(s.smallerSkuId))) continue;
      ordered.push(s);
      placed.add(s.id);
    }
  }
  return [
    "-- Synthetic Google Cloud bill (FOCUS 1.0 columns) for the FinOps Cost Sentinel. Generated: do not edit.",
    "\\set ON_ERROR_STOP on",
    "BEGIN;",
    SCHEMA_SQL,
    insert("projects", ["id", "name", "environment"], data.projects.map((p) => [p.id, p.name, p.environment])),
    insert("sku_prices", ["sku_id", "service_name", "service_category", "description", "pricing_unit", "list_unit_price", "smaller_sku_id"], ordered.map((s) => [s.id, s.serviceName, s.serviceCategory, s.description, s.unit, { raw: s.listUnitPriceUsd.toFixed(6) }, s.smallerSkuId])),
    insert("resources", ["id", "name", "type", "sub_account_id", "region_id", "tags", "created_on"], data.resources.map((r) => [r.id, r.name, r.type, r.subAccountId, r.regionId, r.tags, r.createdOn])),
    insert(
      "costs",
      ["id", "charge_period_start", "charge_period_end", "sub_account_id", "service_name", "service_category", "region_id", "sku_id", "charge_description", "charge_category", "pricing_category", "resource_id", "resource_name", "resource_type", "consumed_quantity", "consumed_unit", "list_cost", "billed_cost", "effective_cost", "commitment_discount_id", "tags"],
      data.costs.map((c) => [c.id, c.date, c.date, c.subAccountId, c.serviceName, c.serviceCategory, c.regionId, c.skuId, c.chargeDescription, c.chargeCategory, c.pricingCategory, c.resourceId, c.resourceName, c.resourceType, c.consumedQuantity, c.consumedUnit, money(c.listCostCents), money(c.billedCostCents), money(c.effectiveCostCents), c.commitmentDiscountId, c.tags]),
    ),
    insert("utilization", ["day", "resource_id", "cpu_avg_pct", "cpu_p95_pct", "gpu_avg_pct"], data.utilization.map((u) => [u.date, u.resourceId, u.cpuAvgPct, u.cpuP95Pct, u.gpuAvgPct])),
    insert("commitments", ["id", "name", "sub_account_id", "start_date", "end_date", "discount_pct", "resource_ids"], data.commitments.map((c) => [c.id, c.name, c.subAccountId, c.start, c.end, c.discountPct, c.resourceIds])),
    insert("owners", ["application", "team", "contact"], data.owners.map((o) => [o.application, o.team, o.contact])),
    insert("coverage", ["day", "sub_account_id", "status", "row_count", "loaded_at"], data.coverage.map((c) => [c.date, c.subAccountId, c.status, c.rows, c.loadedAt])),
    "RESET ROLE;",
    "COMMIT;",
    "",
  ].join("\n");
}
