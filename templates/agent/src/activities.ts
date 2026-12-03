import { fileURLToPath } from "node:url";
import {
  connectHttp,
  gatewayCostUsd,
  loadSkills,
  MODEL_CALL,
  McpToolbox,
  resultText,
  skillsPrompt,
  skillVersions,
  toActivityFailure,
  withHeartbeat,
  type createModels,
  type McpCallResult,
  type McpConnection,
  type ToolCallRecord,
} from "@agents/agent-kit";
import { generateText, Output } from "ai";
import { agentConfig } from "./agent.config.js";
import { PROMPT_VERSION, PROPOSE_SYSTEM, proposePrompt } from "./prompts/index.js";
import { Item, Proposal } from "./schemas.js";

export interface ActivityDeps {
  models: ReturnType<typeof createModels>;
  /** Opens a session with an MCP server. Default: Streamable HTTP to the in-cluster Service. */
  connect?: (server: string) => Promise<McpConnection>;
  /** Where skills live. */
  skillRoots?: string[];
}

/** The agent's own skills folder. Add the shared `@agents/skills` root here if a step needs one of those. */
export function defaultSkillRoots(): string[] {
  return [fileURLToPath(new URL("../skills/", import.meta.url))];
}

/** The JSON a tool returned. A tool that reports an error (an unknown id, say) fails the activity. */
function json(result: McpCallResult): unknown {
  if (result.isError) throw new Error(resultText(result, 500));
  return result.structuredContent ?? JSON.parse(resultText(result, 1_000_000));
}

/**
 * Every side effect of the agent. Each runs as a Temporal activity: retried by policy, never
 * repeated once complete. Tools are reached only through an allow-listed MCP toolbox (ADR-0020);
 * the model is reached only through LiteLLM, by alias. Each tool activity returns the calls it
 * made, so they land in the workflow history and the portal's audit trail.
 */
export function createActivities({ models, connect = (server) => connectHttp(server), skillRoots = defaultSkillRoots() }: ActivityDeps) {
  const withToolbox = async <T>(fn: (toolbox: McpToolbox) => Promise<T>): Promise<T & { calls: ToolCallRecord[] }> => {
    const toolbox = new McpToolbox({ policy: agentConfig.tools, connect });
    try {
      const value = await fn(toolbox);
      return { ...value, calls: toolbox.calls };
    } catch (error) {
      throw toActivityFailure(error);
    } finally {
      await toolbox.close();
    }
  };

  return {
    /** 1. Read the item through the allow-listed get_item tool. */
    async readItem(input: { itemId: string }): Promise<{ item: Item; calls: ToolCallRecord[] }> {
      return withToolbox(async (t) => ({ item: Item.parse(json(await t.call("starter:get_item", { item_id: input.itemId }, "workflow"))) }));
    },

    /** 2. Propose an outcome for the item, or revise the previous proposal with a reviewer's feedback. */
    async proposeOutcome(input: {
      item: Item;
      revision?: { feedback: string; previous: Proposal };
    }): Promise<{ proposal: Proposal; costUsd: number; promptVersion: string; skillVersions: Record<string, string> }> {
      try {
        const skills = await loadSkills(skillRoots, agentConfig.skills.propose);
        const { output, response } = await withHeartbeat((abortSignal) =>
          generateText({
            ...MODEL_CALL,
            abortSignal,
            model: models[agentConfig.models.propose],
            system: `${PROPOSE_SYSTEM}\n\n${skillsPrompt(skills)}`,
            prompt: proposePrompt(input.item, input.revision),
            output: Output.object({ schema: Proposal }),
          }),
        );
        return {
          proposal: Proposal.parse(output),
          costUsd: gatewayCostUsd(response.headers),
          promptVersion: PROMPT_VERSION,
          skillVersions: skillVersions(skills),
        };
      } catch (error) {
        throw toActivityFailure(error);
      }
    },

    /** 5. Record the decision through the workflow-only record_decision tool. Safe to retry: the server keys it by case id. */
    async recordDecision(input: { caseId: string; itemId: string; outcome: string; note?: string }): Promise<{ repeated: boolean; calls: ToolCallRecord[] }> {
      return withToolbox(async (t) => {
        const args = { case_id: input.caseId, item_id: input.itemId, outcome: input.outcome, note: input.note ?? "" };
        const recorded = json(await t.call("starter:record_decision", args, "workflow")) as { repeated?: unknown };
        return { repeated: recorded.repeated === true };
      });
    },
  };
}

export type Activities = ReturnType<typeof createActivities>;
