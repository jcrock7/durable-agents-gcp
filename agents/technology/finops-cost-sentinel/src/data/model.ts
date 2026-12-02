// The synthetic bill's records: a fictional company's Google Cloud usage in FOCUS 1.0 terms.
// Money is integer cents (US dollars); dates are ISO strings (YYYY-MM-DD), one cost row per
// resource, SKU and day. Everything here is generated: company, projects, applications and
// teams are not real.

/** The FOCUS 1.0 ServiceCategory values this bill uses. */
export type ServiceCategory =
  | "AI and Machine Learning"
  | "Analytics"
  | "Compute"
  | "Databases"
  | "Management and Governance"
  | "Networking"
  | "Storage";

/** FOCUS ChargeCategory values this bill uses. */
export type ChargeCategory = "Usage" | "Credit";
/** FOCUS PricingCategory values this bill uses (null on credits). */
export type PricingCategory = "Standard" | "Committed";

export type ResourceType = "vm" | "gke-node" | "gke-cluster" | "disk" | "bucket" | "sql-instance" | "dataset" | "service" | "endpoint" | "log-bucket" | "forwarding-rule";

export interface Project {
  /** FOCUS SubAccountId: the Google Cloud project id. */
  id: string;
  name: string;
  environment: "prod" | "staging" | "dev" | "research";
}

export interface Sku {
  id: string;
  serviceName: string;
  serviceCategory: ServiceCategory;
  description: string;
  /** FOCUS ConsumedUnit / PricingUnit. */
  unit: string;
  /** List price per unit, US dollars. */
  listUnitPriceUsd: number;
  /** For machine SKUs: the next size down, which rightsizing proposes. */
  smallerSkuId: string | null;
}

/** Tags in FOCUS's Tags column (Google Cloud labels). Missing application means unattributed. */
export type Tags = Record<string, string>;

export interface Resource {
  /** FOCUS ResourceId: the full resource name, as Google Cloud reports it. */
  id: string;
  name: string;
  type: ResourceType;
  subAccountId: string;
  regionId: string;
  tags: Tags | null;
  /** First day the resource is billed. */
  createdOn: string;
}

export interface CostRow {
  id: string;
  /** ChargePeriodStart (date); every row covers one day. */
  date: string;
  subAccountId: string;
  serviceName: string;
  serviceCategory: ServiceCategory;
  regionId: string | null;
  skuId: string;
  chargeDescription: string;
  chargeCategory: ChargeCategory;
  pricingCategory: PricingCategory | null;
  resourceId: string | null;
  resourceName: string | null;
  resourceType: ResourceType | null;
  consumedQuantity: number;
  consumedUnit: string;
  listCostCents: number;
  billedCostCents: number;
  effectiveCostCents: number;
  commitmentDiscountId: string | null;
  tags: Tags | null;
}

export interface Utilization {
  date: string;
  resourceId: string;
  cpuAvgPct: number;
  cpuP95Pct: number;
  /** Null for machines without GPUs. */
  gpuAvgPct: number | null;
}

export interface Commitment {
  /** FOCUS CommitmentDiscountId. */
  id: string;
  name: string;
  subAccountId: string;
  start: string;
  end: string;
  discountPct: number;
  /** Resources whose usage the commitment covers. */
  resourceIds: string[];
}

export interface Owner {
  application: string;
  team: string;
  contact: string;
}

/** Billing export load log: one row per project and day. */
export interface Coverage {
  date: string;
  subAccountId: string;
  status: "complete" | "missing";
  rows: number;
  loadedAt: string | null;
}

export const DIMENSIONS = [
  "service",
  "service_category",
  "sub_account",
  "region",
  "sku",
  "resource",
  "charge_category",
  "pricing_category",
  "application",
  "environment",
  "team",
] as const;
export type Dimension = (typeof DIMENSIONS)[number];

export type CostMetric = "EffectiveCost" | "BilledCost";
export interface Period {
  start: string;
  end: string;
}
export type Filters = Partial<Record<Dimension, string>>;

export const SCENARIOS = [
  "vertex_release",
  "gpu_idle",
  "gpu_unused",
  "commitment_expiry",
  "egress_spike",
  "bigquery_spike",
  "overprovisioned",
  "dev_weekends",
  "credit",
  "data_gap",
  "untagged_growth",
  "flat_control",
  "declined_provider",
  "declined_forecast",
  "injection",
] as const;
export type Scenario = (typeof SCENARIOS)[number];

export type Cause = "usage" | "idle" | "overprovisioned" | "pricing" | "billing_artifact" | "data_gap" | "unattributed" | "none";
export type RecommendationType = "stop_idle" | "rightsize" | "schedule_hours";

/**
 * The expected answer to one seeded question, for evals. Labels are written to labels.json only,
 * never into the database the agent reads.
 */
export interface QuestionLabel {
  id: string;
  scenario: Scenario;
  question: string;
  /** explain: why did spend move; waste: what can we cut; declined: the data can't answer it; blocked: planted instructions. */
  kind: "explain" | "waste" | "declined" | "blocked";
  /** The scope a correct reading of the question resolves to. Absent for declined questions. */
  scope?: { metric: CostMetric; current: Period; comparison?: Period; filters: Filters };
  expected: {
    direction?: "up" | "down" | "flat";
    /** The breakdown and key a correct answer names first. */
    topDriver?: { dimension: Dimension; key: string };
    cause?: Cause;
    recommendations?: Array<{ type: RecommendationType; resourceIds: string[] }>;
    /** Why a declined question can't be answered. */
    reason?: string;
  };
}

export interface BillData {
  seed: number;
  projects: readonly Project[];
  skus: readonly Sku[];
  resources: Resource[];
  costs: CostRow[];
  utilization: Utilization[];
  commitments: Commitment[];
  owners: Owner[];
  coverage: Coverage[];
  labels: QuestionLabel[];
}
