// Typed stub: the workflow and its tests compile against these signatures. Task 4 implements them
// (MCP toolbox for the tools, LiteLLM for the proposal).
import type { createModels, McpConnection } from "@agents/agent-kit";
import type { Item, Proposal } from "./schemas.js";

export interface ActivityDeps {
  models: ReturnType<typeof createModels>;
  /** Opens a session with an MCP server. Default: Streamable HTTP to the in-cluster Service. */
  connect?: (server: string) => Promise<McpConnection>;
  /** Where skills live. */
  skillRoots?: string[];
}

const notImplemented = (): never => {
  throw new Error("not implemented");
};

export function createActivities(_deps: ActivityDeps) {
  return {
    /** Read the item through the allow-listed get_item tool. */
    async readItem(_input: { itemId: string }): Promise<Item> {
      return notImplemented();
    },
    /** Propose an outcome for the item, or revise the previous proposal with a reviewer's feedback. */
    async proposeOutcome(_input: {
      item: Item;
      revision?: { feedback: string; previous: Proposal };
    }): Promise<{ proposal: Proposal; costUsd: number; promptVersion: string; skillVersions: Record<string, string> }> {
      return notImplemented();
    },
    /** Record the decision through the workflow-only record_decision tool. Safe to retry. */
    async recordDecision(_input: { caseId: string; itemId: string; outcome: string; note?: string }): Promise<{ repeated: boolean }> {
      return notImplemented();
    },
  };
}

export type Activities = ReturnType<typeof createActivities>;
