// Everything that defines this agent's behavior and limits, in one place.
// Imported by workflow code, so it must stay plain data.
export const agentConfig = {
  name: "starter",
  title: "Starter",
  taskQueue: "starter",
  /** Workflow type the API and scripts start a case with. */
  workflowType: "reviewStarterCase",
  /** Every case's workflow id starts with this. */
  casePrefix: "starter-",

  /** Environment variable with this agent's LiteLLM virtual key (from Secret litellm-agent-keys). */
  apiKeyEnv: "LITELLM_KEY_STARTER",

  /** LiteLLM aliases per step. */
  models: { propose: "smart" },

  /**
   * MCP tool allow-list (ADR-0020). Write tools are workflow-only: the workflow calls them after
   * approval where the rules below require it; the model never sees them.
   */
  tools: {
    allow: ["starter:get_item", "starter:list_items", "starter:record_decision"],
    workflowOnly: ["starter:record_decision"],
  },

  /** Skills loaded into each step's prompt. */
  skills: { propose: ["starter-policy"] },

  /** A person approves at or above this amount (integer cents), for these categories, and for every rejection. */
  approval: { amountCents: 50_000, alwaysFor: ["services"] },
  /** How long a proposal waits for a reviewer, and how many times a reviewer may send it back. */
  review: { days: 7, maxRevisions: 2 },
} as const;
