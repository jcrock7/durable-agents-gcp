import { fileURLToPath } from "node:url";
import { createModels, requireEnv, type AgentRegistration } from "@agents/agent-kit";
import { createActivities } from "./activities.js";
import { agentConfig } from "./agent.config.js";

export { agentConfig } from "./agent.config.js";
export { route } from "./route.js";
export type { CaseInput, Item, Proposal } from "./schemas.js";
export type { CaseResult, CaseState } from "./types.js";

/** Registered by apps/worker: everything it needs to run this agent. */
export const starterAgent: AgentRegistration = {
  name: agentConfig.name,
  taskQueue: agentConfig.taskQueue,
  workflowsPath: fileURLToPath(new URL("./workflows/index.js", import.meta.url)),
  createActivities: () => createActivities({ models: createModels({ apiKey: requireEnv(agentConfig.apiKeyEnv) }) }),
};
