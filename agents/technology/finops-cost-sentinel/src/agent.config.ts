// Everything that defines this agent's behavior and limits, in one place.
// Imported by workflow code, so it must stay plain data.
export const agentConfig = {
  name: "finops-cost-sentinel",
  taskQueue: "finops-cost-sentinel",

  /** Environment variable with this agent's LiteLLM virtual key (from Secret litellm-agent-keys). */
  apiKeyEnv: "LITELLM_KEY_FINOPS_COST_SENTINEL",

  /** LiteLLM aliases per step. */
  models: { scope: "fast", investigate: "fast", explain: "smart" },

  /**
   * MCP tool allow-list (ADR-0020). Write tools are workflow-only: the workflow records answers
   * and decisions; the model never sees them.
   */
  tools: {
    allow: [
      "finops-read:get_coverage",
      "finops-read:compare_periods",
      "finops-read:daily_cost",
      "finops-read:top_resources",
      "finops-read:get_resource",
      "finops-read:get_utilization",
      "finops-read:get_commitments",
      "finops-read:get_owners",
      "finops-read:unattributed_cost",
      "finops-read:find_idle_resources",
      "finops-read:find_weekend_idle",
      "finops-read:find_rightsizing",
      "finops-read:estimate_savings",
      "finops-write:record_answer",
      "finops-write:record_recommendation",
      "finops-write:set_recommendation_status",
    ],
    workflowOnly: ["finops-write:record_answer", "finops-write:record_recommendation", "finops-write:set_recommendation_status"],
  },

  analysis: {
    /**
     * "Today" for relative dates in questions ("last week"). The synthetic bill's fixed today; on
     * real billing data this becomes the day the question is asked.
     */
    today: "2026-11-17",
    /** EffectiveCost unless the question is about the invoice. */
    defaultMetric: "EffectiveCost",
    /** With no period in the question: the last 7 days of data against the 7 before. */
    defaultDays: 7,
    /** Rows per breakdown before "(other)". */
    topN: 8,
    /** A billing or data cause above this share of the change is reported as a main driver. */
    majorShare: 0.2,
    /** Under this share of the comparison total, the answer is "no material change". */
    flatShare: 0.03,
    /** Longest period a tool accepts (finops.check_period). */
    maxPeriodDays: 92,
  },

  /** Waste thresholds, passed to the finops-read find_* tools. Example values, set per organization. */
  waste: {
    /** Window the scans look at, ending on the current period's last day. */
    windowDays: 14,
    idle: { maxGpuPct: 5, maxCpuPct: 3, minDays: 3, minDailyCost: 5 },
    weekend: { maxCpuPct: 5, minDailyCost: 5 },
    rightsize: { maxP95Pct: 40, minDays: 14 },
    /** Projects whose machines are only ever rightsized or scheduled, never stopped (finops-recommendation-policy). */
    productionProjects: ["tw-prod"],
  },

  /** How long recommendations wait for a decision, and how long a case takes follow-up questions. */
  review: { days: 7 },
  followUp: { days: 7 },
  limits: { investigateRounds: 6, followUps: 5, explainAttempts: 2 },
} as const;

export type AgentConfig = typeof agentConfig;
