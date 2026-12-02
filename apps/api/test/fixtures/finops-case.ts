// Shared case fixtures: used by these API tests and by the web case-page render tests (apps/web/test/case-pages.test.ts).

// Cost Sentinel cases: the caseState shape of agents/technology/finops-cost-sentinel/src/types.ts. The waiting case is
// the demo question (Q02 in that agent's README): two A100 GPU nodes in tw-ml-research created for a training job on
// 27 Oct and idle since it ended on 2 Nov. Figures are integer cents; each breakdown adds up to its total.
export const C = (m: number) => `2026-11-29T08:${String(m).padStart(2, "0")}:00.000Z`;
export const call = (ref: string, at: string, args: Record<string, unknown> = {}, caller = "workflow") => ({ id: `${ref}@${at}`, ref, server: ref.split(":")[0], tool: ref.split(":")[1], caller, args, outcome: "ok", durationMs: 12, at });

const ML = [{ dimension: "sub_account", value: "tw-ml-research" }];
export const scope = {
  kind: "explain",
  metric: "EffectiveCost",
  current: { start: "2026-11-03", end: "2026-11-16" },
  comparison: { start: "2026-10-20", end: "2026-11-02" },
  filters: ML,
  firstDimension: "sku",
  wasteChecks: ["idle"],
};
const bscope = { metric: scope.metric, current: scope.current, comparison: scope.comparison, filters: ML };
const rows = (keys: Array<[string, number, number]>) => keys.map(([key, currentCents, comparisonCents]) => ({ key, currentCents, comparisonCents, deltaCents: currentCents - comparisonCents }));
const breakdown = (dimension: string, keys: Array<[string, number, number]>) => ({
  scope: bscope,
  dimension,
  totalCurrentCents: keys.reduce((s, k) => s + k[1], 0),
  totalComparisonCents: keys.reduce((s, k) => s + k[2], 0),
  totalDeltaCents: keys.reduce((s, k) => s + k[1] - k[2], 0),
  rows: rows(keys),
});
const SKUS: Array<[string, number, number]> = [
  ["CE-A2-HIGHGPU-4G", 987_168, 493_584],
  ["CE-N2-STANDARD-8", 240_000, 232_000],
  ["GCS-STANDARD-STORAGE", 121_187, 110_553],
  ["(other)", 72_000, 66_000],
];
const SERVICES: Array<[string, number, number]> = [
  ["Compute Engine", 1_256_168, 755_584],
  ["Cloud Storage", 121_187, 110_553],
  ["(other)", 43_000, 36_000],
];
const csv = (keys: Array<[string, number, number]>) =>
  JSON.stringify(keys.map(([key, c, p]) => ({ key, current_cost: (c / 100).toFixed(2), comparison_cost: (p / 100).toFixed(2), delta: ((c - p) / 100).toFixed(2) })));
const total: Array<[string, number, number]> = [["(total)", 1_420_355, 902_137]];

export const POOL = (n: number) => `//compute.googleapis.com/projects/tw-ml-research/zones/us-central1-a/instances/gke-training-gpu-pool-${n}`;

export const evidence = [
  { ref: "E1", source: "finops-read:compare_periods", args: { cost_metric: "EffectiveCost", sub_account: "tw-ml-research" }, excerpt: csv(total), breakdown: breakdown("", total) },
  { ref: "E2", source: "finops-read:get_coverage", args: { start_date: "2026-10-20", end_date: "2026-11-16" }, excerpt: '[{"sub_account_id":"tw-ml-research","days_present":28,"last_load":"2026-11-17"}]' },
  { ref: "E3", source: "finops-read:compare_periods", args: { dimension: "charge_category", sub_account: "tw-ml-research" }, excerpt: csv([["Usage", 1_420_355, 902_137]]), breakdown: breakdown("charge_category", [["Usage", 1_420_355, 902_137]]) },
  { ref: "E4", source: "finops-read:compare_periods", args: { dimension: "service", sub_account: "tw-ml-research" }, excerpt: csv(SERVICES), breakdown: breakdown("service", SERVICES) },
  { ref: "E5", source: "finops-read:compare_periods", args: { dimension: "sku", sub_account: "tw-ml-research" }, excerpt: csv(SKUS), breakdown: breakdown("sku", SKUS) },
  { ref: "E6", source: "finops-read:get_utilization", args: { resource_id: POOL(1) }, excerpt: '[{"day":"2026-11-03","avg_gpu_pct":"1.4","avg_cpu_pct":"0.9"},{"day":"2026-11-16","avg_gpu_pct":"1.1","avg_cpu_pct":"0.8"}]' },
  { ref: "E7", source: "finops-read:find_idle_resources", args: { start_date: "2026-11-03", end_date: "2026-11-16", max_gpu_pct: 5 }, excerpt: '[{"name":"gke-training-gpu-pool-1","idle_days":14},{"name":"gke-training-gpu-pool-2","idle_days":14}]' },
  { ref: "E8", source: "finops-read:estimate_savings", args: { resource_id: POOL(1), action: "stop" }, excerpt: '[{"monthly_saving":"10717.82"}]' },
  { ref: "E9", source: "finops-read:estimate_savings", args: { resource_id: POOL(2), action: "stop" }, excerpt: '[{"monthly_saving":"10717.82"}]' },
];

export const answer = {
  seq: 1,
  question: "Why did ml-research spend go up over the last two weeks?",
  asker: "maria.lead@tidewater.example",
  scope,
  scopeNotes: [],
  headline: { currentCents: 1_420_355, comparisonCents: 902_137, deltaCents: 518_218, flat: false },
  text: "Spend in tw-ml-research rose +$5,182.18 in the two weeks to 16 Nov [E1]. Almost all of it is the A100 GPU SKU CE-A2-HIGHGPU-4G, up +$4,935.84 [E5]: two GPU nodes created for a training job on 27 Oct have kept running since the job ended on 2 Nov, with GPU utilization under 2% [E6].",
  cause: "idle",
  primaryRef: "E5",
  dimension: "sku",
  drivers: [
    {
      rank: 1,
      key: "CE-A2-HIGHGPU-4G",
      dimension: "sku",
      currentCents: 987_168,
      comparisonCents: 493_584,
      deltaCents: 493_584,
      cause: "idle",
      evidenceRefs: ["E5", "E6", "E7"],
      note: "Two a2-highgpu-4g nodes billed every day of the period while their GPUs sat under 2% busy.",
      owner: { team: "ml-platform", contact: "ml-platform@tidewater.example" },
    },
  ],
  otherCents: 24_634,
  reconciled: true,
  reconcileProblems: [],
  caveats: ["Utilization is a daily average; a short job inside a day would not show."],
  dataFindings: { missing: [], gapCents: 0, nonUsageDeltaCents: 0, gapShare: 0, nonUsageShare: 0 },
  citedEvidence: ["E1", "E5", "E6", "E7"],
};

const rec = (n: number) => ({
  id: n,
  type: "stop_idle",
  resourceId: POOL(n),
  resourceName: `gke-training-gpu-pool-${n}`,
  subAccountId: "tw-ml-research",
  team: "ml-platform",
  monthlySavingCents: 1_071_782,
  basis: "average daily effective cost over the 7 days to 2026-11-16 (352.56) x 30.4 days",
  rationale: `GPU utilization under 2% every day since 2026-11-03 [E6]; the training job it was created for ended on 2026-11-02 [E7].`,
  evidenceRefs: ["E6", "E7", `E${7 + n}`],
  status: "proposed",
});

export const waiting = {
  question: answer.question,
  asker: answer.asker,
  stage: "awaiting_review",
  reasons: [],
  scope,
  answer,
  answers: [answer],
  evidence,
  recommendations: [rec(1), rec(2)],
  droppedRecommendations: [],
  followUps: [],
  draftVersion: 1,
  timeline: [
    { name: "Read the question", at: C(0), detail: "EffectiveCost · 2026-11-03 to 2026-11-16 against 2026-10-20 to 2026-11-02 · sub_account=tw-ml-research", state: "done", narration: "Read as the last two weeks of tw-ml-research against the two weeks before." },
    { name: "Measure", at: C(1), detail: "$14,203.55 against $9,021.37 (+$5,182.18)", state: "done" },
    { name: "Data checks", at: C(1), detail: "export complete · no credits or adjustments", state: "done" },
    { name: "Investigate", at: C(3), detail: "4 tool results · 4 model steps", state: "done", narration: "Followed the rise from Compute Engine to the A2 GPU SKU and checked the nodes' utilization." },
    { name: "Answer", at: C(4), detail: "1 drivers · reconciled · cause idle", state: "done", narration: "Two idle A100 nodes explain almost all of the rise." },
    { name: "Waste scan", at: C(5), detail: "idle over 2026-11-03 to 2026-11-16: 2 candidates, $21,435.64 a month", state: "done", narration: "Found 2 things worth changing, saving about $21,435.64 a month." },
    { name: "Waiting for a decision", at: C(6), detail: "2 recommendations, $21,435.64 a month", state: "now", narration: "Waiting for a person to approve or reject the recommendations. Nothing changes until then, and the agent changes nothing itself." },
  ],
  toolCalls: [
    call("finops-read:compare_periods", C(1)),
    call("finops-read:get_coverage", C(1)),
    call("finops-read:compare_periods", C(1), { dimension: "charge_category" }),
    call("finops-read:compare_periods", C(2), { dimension: "service" }, "model"),
    call("finops-read:compare_periods", C(2), { dimension: "sku" }, "model"),
    call("finops-read:get_utilization", C(3), {}, "model"),
    call("finops-read:find_idle_resources", C(5)),
    call("finops-read:estimate_savings", C(5)),
    call("finops-read:estimate_savings", C(5)),
    call("finops-write:record_answer", C(5), { case_id: "cost-2", seq: 1 }),
    call("finops-write:record_recommendation", C(6), { case_id: "cost-2", type: "stop_idle" }),
    call("finops-write:record_recommendation", C(6), { case_id: "cost-2", type: "stop_idle" }),
  ],
  skillVersions: { "focus-cost-analysis": "1.0", "finops-recommendation-policy": "1.0", "untrusted-content": "1.0" },
  usage: [
    { step: "scope", model: "fast", inputTokens: 900, outputTokens: 120, costUsd: 0.0004 },
    { step: "investigate", model: "fast", inputTokens: 5000, outputTokens: 300, costUsd: 0.0011 },
    { step: "explain", model: "smart", inputTokens: 8000, outputTokens: 400, costUsd: 0.0062 },
  ],
  promptVersion: "2026-11-30.1",
};

/** The same case after the reviewer approved, and a follow-up was asked and answered: open for more. */
const followUpAnswer = {
  ...answer,
  seq: 2,
  question: "Break that down by environment",
  asker: "maria.lead@tidewater.example",
  scope: { ...scope, firstDimension: "environment" },
  text: "By environment, the rise is in training: +$4,935.84 [E10], the two GPU nodes. Everything else in tw-ml-research moved by +$246.34.",
  primaryRef: "E10",
  dimension: "environment",
  drivers: [{ ...answer.drivers[0]!, key: "training", dimension: "environment", evidenceRefs: ["E10", "E6"] }],
  caveats: [],
  citedEvidence: ["E10", "E6"],
};
const ENVS: Array<[string, number, number]> = [
  ["training", 987_168, 493_584],
  ["research", 361_187, 342_553],
  ["(other)", 72_000, 66_000],
];
export const approvedOpen = {
  ...waiting,
  stage: "open_for_follow_up",
  reviewer: "maria.lead@tidewater.example",
  reviewNote: "Stop both; the next run is in January",
  answer: followUpAnswer,
  answers: [answer, followUpAnswer],
  evidence: [...evidence, { ref: "E10", source: "finops-read:compare_periods", args: { dimension: "environment", sub_account: "tw-ml-research" }, excerpt: csv(ENVS), breakdown: breakdown("environment", ENVS) }],
  recommendations: [rec(1), rec(2)].map((r) => ({ ...r, status: "approved", decidedBy: "maria.lead@tidewater.example" })),
  changeRequests: [{ opened: true, number: 41, url: "https://github.com/example/fleet/pull/41", branch: "finops/cost-3", path: "finops/changes/cost-3.yaml", recommendationIds: [1, 2] }],
  followUps: [{ question: "Break that down by environment", asker: "maria.lead@tidewater.example", at: C(30) }],
  openUntil: "2026-12-06T08:40:00.000Z",
  timeline: [
    ...waiting.timeline.map((t) => ({ ...t, state: "done" })),
    { name: "Approved", at: C(20), detail: "maria.lead@tidewater.example · Stop both; the next run is in January", state: "done", narration: "maria.lead@tidewater.example approved the recommendations: Stop both; the next run is in January." },
    { name: "Open for follow-up questions", at: C(21), detail: "until 2026-12-06", state: "done" },
    { name: "Read the question (follow-up 1)", at: C(31), detail: "EffectiveCost · 2026-11-03 to 2026-11-16 against 2026-10-20 to 2026-11-02 · sub_account=tw-ml-research", state: "done" },
    { name: "Measure", at: C(32), detail: "$14,203.55 against $9,021.37 (+$5,182.18)", state: "done" },
    { name: "Answer (follow-up 1)", at: C(38), detail: "1 drivers · reconciled · cause idle", state: "done" },
    { name: "Open for follow-up questions", at: C(40), detail: "until 2026-12-06", state: "now", narration: "The answer is ready. The case takes follow-up questions for the next few days." },
  ],
  toolCalls: [
    ...waiting.toolCalls,
    call("finops-write:set_recommendation_status", C(19), { recommendation_id: 1, status: "approved", decided_by: "maria.lead@tidewater.example" }),
    call("finops-write:set_recommendation_status", C(19), { recommendation_id: 2, status: "approved", decided_by: "maria.lead@tidewater.example" }),
    call("finops-read:compare_periods", C(35), { dimension: "environment" }, "model"),
    call("finops-write:record_answer", C(39), { case_id: "cost-2", seq: 2 }),
  ],
};

/** A question the billing data cannot answer. */
export const declined = {
  question: "How much did we spend on AWS this month?",
  stage: "done",
  status: "declined",
  reasons: ["the billing data covers Google Cloud only; it has no AWS spend"],
  answers: [],
  evidence: [],
  recommendations: [],
  droppedRecommendations: [],
  followUps: [],
  draftVersion: 0,
  timeline: [
    { name: "Declined", at: C(0), detail: "the billing data covers Google Cloud only; it has no AWS spend", state: "done", narration: "The question was declined: the billing data covers Google Cloud only; it has no AWS spend." },
    { name: "Finished: declined", at: C(0), detail: "the billing data covers Google Cloud only; it has no AWS spend", state: "done" },
  ],
  toolCalls: [],
  skillVersions: { "focus-cost-analysis": "1.0" },
  usage: [{ step: "scope", model: "fast", inputTokens: 700, outputTokens: 60, costUsd: 0.0003 }],
  promptVersion: "2026-11-30.1",
};

/** An answered question where part of the change is missing export days, not spend (Q10). */
const GAP: Array<[string, number, number]> = [
  ["Compute Engine", 310_000, 402_000],
  ["Cloud SQL", 88_000, 116_000],
  ["(other)", 40_000, 52_000],
];
const gapScope = { ...scope, current: { start: "2026-10-01", end: "2026-10-07" }, comparison: { start: "2026-09-24", end: "2026-09-30" }, filters: [{ dimension: "sub_account", value: "tw-staging" }], firstDimension: "service", wasteChecks: [] };
const gapBreakdown = { ...breakdown("service", GAP), scope: { metric: gapScope.metric, current: gapScope.current, comparison: gapScope.comparison, filters: gapScope.filters } };
const gapAnswer = {
  ...answer,
  question: "Why did staging spend drop in the first week of October?",
  asker: undefined,
  scope: gapScope,
  headline: { currentCents: 438_000, comparisonCents: 570_000, deltaCents: -132_000, flat: false },
  text: "Staging spend fell −$1,320.00 [E1], but the billing export is missing tw-staging for 6 and 7 Oct [E2]: about $1,140.00 of spend is not in the data, so most of the drop is missing data, not lower spend.",
  cause: "data_gap",
  primaryRef: "E3",
  dimension: "service",
  drivers: [{ rank: 1, key: "Compute Engine", dimension: "service", currentCents: 310_000, comparisonCents: 402_000, deltaCents: -92_000, cause: "data_gap", evidenceRefs: ["E3", "E2"], note: "The two missing days account for most of the fall." }],
  otherCents: -40_000,
  caveats: ["The billing export is missing tw-staging for 2026-10-06 and 2026-10-07 (the current period); about $1,140.00 of spend is not in the data, so part of the change is missing data, not spend."],
  dataFindings: { missing: [{ subAccountId: "tw-staging", days: ["2026-10-06", "2026-10-07"], period: "current" }], gapCents: 114_000, nonUsageDeltaCents: 0, gapShare: 0.86, nonUsageShare: 0 },
  citedEvidence: ["E1", "E2", "E3"],
};
export const dataGap = {
  ...declined,
  question: gapAnswer.question,
  status: "answered",
  reasons: [],
  scope: gapScope,
  answer: gapAnswer,
  answers: [gapAnswer],
  evidence: [
    { ref: "E1", source: "finops-read:compare_periods", args: { sub_account: "tw-staging" }, excerpt: "[]", breakdown: { ...gapBreakdown, dimension: "", rows: [] } },
    { ref: "E2", source: "finops-read:get_coverage", args: { start_date: "2026-09-24", end_date: "2026-10-07" }, excerpt: '[{"sub_account_id":"tw-staging","days_present":12}]' },
    { ref: "E3", source: "finops-read:compare_periods", args: { dimension: "service", sub_account: "tw-staging" }, excerpt: csv(GAP), breakdown: gapBreakdown },
  ],
  timeline: [
    { name: "Read the question", at: C(0), detail: "EffectiveCost · 2026-10-01 to 2026-10-07 against 2026-09-24 to 2026-09-30 · sub_account=tw-staging", state: "done" },
    { name: "Measure", at: C(1), detail: "$4,380.00 against $5,700.00 (−$1,320.00)", state: "done" },
    { name: "Data checks", at: C(1), detail: "missing tw-staging 2026-10-06, 2026-10-07 (86% of the change) · no credits or adjustments", state: "done" },
    { name: "Investigate", at: C(2), detail: "1 tool results · 2 model steps", state: "done" },
    { name: "Answer", at: C(3), detail: "1 drivers · reconciled · cause data_gap", state: "done" },
    { name: "Finished: answered", at: C(4), detail: "", state: "done" },
  ],
  toolCalls: [call("finops-read:compare_periods", C(1)), call("finops-read:get_coverage", C(1)), call("finops-read:compare_periods", C(2), { dimension: "service" }, "model"), call("finops-write:record_answer", C(3))],
};
