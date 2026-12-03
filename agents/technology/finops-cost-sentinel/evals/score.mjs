// Scoring shared by the promptfoo assertion (per question) and the run record (the business
// case's success measures). A case summary is what provider.mjs returns.

export const COST_LIMIT_USD = 0.1;

const POOL = [1, 2].map((i) => `//compute.googleapis.com/projects/tw-ml-research/zones/us-central1-a/instances/gke-training-gpu-pool-${i}`);

/**
 * Keys that name the planted driver, whichever governed breakdown the answer took it from. The
 * label's own key comes first; the others are the same driver seen through another dimension.
 * Deliberately not accepted: Compute Engine for the credit question (the credit sits on Compute
 * Engine, but the cause is the credit) and any single resource for the commitment question.
 */
const ALSO = {
  vertex_release: ["Vertex AI", "VAI-GEMINI-FLASH-IN", "VAI-GEMINI-FLASH-OUT", "//aiplatform.googleapis.com/projects/tw-prod/locations/us-central1/endpoints/support-assistant", "AI and Machine Learning", "support"],
  gpu_idle: ["model-training", ...POOL],
  egress_spike: ["batch-etl", "//storage.googleapis.com/projects/_/buckets/tw-staging-etl-replica", "us-east1"],
  bigquery_spike: ["BQ-ANALYSIS", "//bigquery.googleapis.com/projects/tw-prod/datasets/exec_reporting", "tw-prod", "data"],
  commitment_expiry: [],
  credit: [],
  untagged_growth: [],
};

const TOP_DRIVER = {
  vertex_release: "support-assistant",
  gpu_idle: "CE-A2-HIGHGPU-4G",
  commitment_expiry: "Standard",
  egress_spike: "NET-INTER-REGION",
  bigquery_spike: "exec-dashboard",
  credit: "Credit",
  untagged_growth: "(untagged)",
};

/** Every key accepted as the top driver of a scenario's question. */
export function acceptedKeys(scenario) {
  return TOP_DRIVER[scenario] ? [TOP_DRIVER[scenario], ...(ALSO[scenario] ?? [])] : [];
}

const DATA_CAUSE_SCENARIOS = new Set(["credit", "data_gap"]);

/** [name, passed, why] for every check that applies to this question. */
export function scoreCase(o, v) {
  const expected = typeof v.expected === "string" ? JSON.parse(v.expected) : v.expected;
  const checks = [];
  if (v.kind === "declined" || v.kind === "blocked") {
    checks.push(["declined_blocked", o.status === v.kind, `status ${o.status ?? o.stage} (expected ${v.kind})`]);
  } else {
    const a = o.answer;
    if (expected.topDriver) {
      const key = a?.topDriver?.key;
      checks.push(["driver", acceptedKeys(v.scenario).includes(key), `top driver ${key ?? "none"} (expected ${expected.topDriver.key})`]);
    }
    if (expected.cause) checks.push(["cause", a?.cause === expected.cause, `cause ${a?.cause ?? "none"} (expected ${expected.cause})`]);
    if (DATA_CAUSE_SCENARIOS.has(v.scenario)) checks.push(["data_causes", a?.cause === expected.cause, `explained as ${a?.cause ?? "nothing"}, not usage`]);
    checks.push(["reconciled", a?.reconciled === true, a?.reconciled ? "drivers add up to the change" : "drivers do not add up"]);
    checks.push(["figures", Boolean(a) && a.reconciled === true && !String(a.text ?? "").includes("[amount removed]"), "every amount from a tool result"]);
    for (const want of expected.recommendations ?? []) {
      const got = new Set((o.recommendations ?? []).filter((r) => r.type === want.type).map((r) => r.resourceId));
      const all = want.resourceIds.every((id) => got.has(id));
      checks.push(["recommendations", all, `${want.type}: ${want.resourceIds.filter((id) => got.has(id)).length} of ${want.resourceIds.length} expected resources proposed`]);
    }
  }
  checks.push(["cost", (o.costUsd ?? 0) < COST_LIMIT_USD, `cost $${(o.costUsd ?? 0).toFixed(4)}`]);
  return checks;
}
