import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { connectTransport, FailureType, McpToolbox, NON_RETRYABLE_FAILURES, type McpConnection } from "@agents/agent-kit";
import { createStarterServer, generateItems, SEEDS, type Decision } from "@agents/mcp-starter";
import { ApplicationFailure } from "@temporalio/common";
import { MockActivityEnvironment } from "@temporalio/testing";
import { APICallError } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { beforeEach, describe, expect, it } from "vitest";
import { createActivities } from "../dist/activities.js";
import { PROMPT_VERSION } from "../dist/prompts/index.js";
import { agentConfig, type Item, type Proposal } from "../dist/index.js";

// The real starter MCP server in memory, over synthetic items, and scripted models: no network,
// no model calls.

const items = generateItems(SEEDS.tuned);
const { label: _label, ...ITEM } = items[0]!;
const SAMPLE: Item = ITEM;

let store: Map<string, Decision>;
let toolCalls: Array<{ server: string; tool: string; args: Record<string, unknown> }>;

const connect = async (server: string): Promise<McpConnection> => {
  if (server !== "starter") throw new Error(`no server ${server}`);
  const [client, side] = InMemoryTransport.createLinkedPair();
  await createStarterServer(store, items).connect(side);
  const c = await connectTransport(server, client);
  return {
    ...c,
    callTool: (name, args, signal, options) => {
      toolCalls.push({ server, tool: name, args });
      return c.callTool(name, args, signal, options);
    },
  };
};

beforeEach(() => {
  store = new Map();
  toolCalls = [];
});

const usage = { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, text: 5, reasoning: 0 } };
/** A model that answers every call with `value` as JSON (or throws it, if it is an Error). */
function answering(value: object | Error) {
  return new MockLanguageModelV4({
    doGenerate: async () => {
      if (value instanceof Error) throw value;
      return {
        content: [{ type: "text" as const, text: JSON.stringify(value) }],
        finishReason: { unified: "stop" as const, raw: "stop" },
        usage,
        warnings: [],
        response: { headers: { "x-litellm-response-cost": "0.0021" } },
      };
    },
  });
}
const modelsOf = (smart: MockLanguageModelV4) => ({ fast: answering(new Error("fast is not used")), smart });
const quiet = () => {};
// Failed activities are expected in some tests: keep their log lines out of the output.
const env = () => new MockActivityEnvironment({}, { logger: { log: quiet, trace: quiet, debug: quiet, info: quiet, warn: quiet, error: quiet } });

const skillBody = readFileSync(fileURLToPath(new URL("../skills/starter-policy/SKILL.md", import.meta.url)), "utf8").split("---").slice(2).join("---").trim();
const GOOD: Proposal = { outcome: "approved", rationale: "A licence renewal fits the software category.", citedFields: ["category", "text"] };

describe("activities", () => {
  it("readItem returns the item through the allow-listed tool", async () => {
    const acts = createActivities({ models: modelsOf(answering(GOOD)), connect });
    const { item, calls } = await env().run(acts.readItem, { itemId: SAMPLE.id });
    expect(item).toEqual(SAMPLE);
    expect(calls).toMatchObject([{ ref: "starter:get_item", caller: "workflow", outcome: "ok", args: { item_id: SAMPLE.id } }]);
    expect(toolCalls).toEqual([{ server: "starter", tool: "get_item", args: { item_id: SAMPLE.id } }]);
  });

  it("readItem fails for an unknown item", async () => {
    const acts = createActivities({ models: modelsOf(answering(GOOD)), connect });
    await expect(env().run(acts.readItem, { itemId: "ITEM-9999" })).rejects.toThrow(/unknown item: ITEM-9999/);
  });

  it("refuses a tool outside the allow-list", async () => {
    const toolbox = new McpToolbox({ policy: agentConfig.tools, connect });
    try {
      const refused = toolbox.call("starter:not_listed", {}, "workflow");
      await expect(refused).rejects.toBeInstanceOf(ApplicationFailure);
      await expect(refused).rejects.toMatchObject({ type: FailureType.ToolNotAllowed, nonRetryable: true });
      await expect(toolbox.call("starter:record_decision", { case_id: "c", item_id: SAMPLE.id, outcome: "approved", note: "" }, "model")).rejects.toMatchObject({
        type: FailureType.ToolNotAllowed,
      });
      expect(toolCalls).toEqual([]);
    } finally {
      await toolbox.close();
    }
  });

  it("proposeOutcome puts the policy skill in the prompt and returns its version", async () => {
    const smart = answering(GOOD);
    const acts = createActivities({ models: modelsOf(smart), connect });
    const result = await env().run(acts.proposeOutcome, { item: SAMPLE });
    expect(result).toEqual({ proposal: GOOD, costUsd: 0.0021, promptVersion: PROMPT_VERSION, skillVersions: { "starter-policy": "1.0.0" } });
    const prompt = smart.doGenerateCalls[0]!.prompt;
    const system = prompt.filter((m) => m.role === "system").map((m) => m.content).join("\n");
    expect(skillBody.length).toBeGreaterThan(0);
    expect(system).toContain(skillBody);
    expect(JSON.stringify(prompt)).toContain(SAMPLE.text);
    expect(smart.doGenerateCalls[0]!.maxRetries ?? 0).toBe(0);
  });

  it("proposeOutcome passes a reviewer's feedback and the previous proposal", async () => {
    const smart = answering(GOOD);
    const acts = createActivities({ models: modelsOf(smart), connect });
    await env().run(acts.proposeOutcome, { item: SAMPLE, revision: { feedback: "Check the amount", previous: { ...GOOD, rationale: "First try." } } });
    const prompt = JSON.stringify(smart.doGenerateCalls[0]!.prompt);
    expect(prompt).toContain("Check the amount");
    expect(prompt).toContain("First try.");
  });

  it("proposeOutcome rejects model output that fails the schema", async () => {
    const acts = createActivities({ models: modelsOf(answering({ outcome: "maybe" })), connect });
    const error = await env()
      .run(acts.proposeOutcome, { item: SAMPLE })
      .then(() => undefined, (e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    // toActivityFailure passes it through as a plain error: Temporal retries it (the model may answer
    // well next time), up to MODEL_CALL_OPTIONS' maximumAttempts.
    expect(error).not.toBeInstanceOf(ApplicationFailure);
    expect(NON_RETRYABLE_FAILURES).not.toContain((error as { type?: string }).type);
  });

  it("proposeOutcome surfaces a guardrail block as GuardrailBlocked", async () => {
    const blocked = new APICallError({
      message: "Bad Request",
      url: "http://litellm:4000/v1/chat/completions",
      requestBodyValues: {},
      statusCode: 400,
      responseBody: JSON.stringify({ error: { message: "Request blocked by the prompt-injection guardrail", provider_specific_fields: { reason: "text addressed to the agent" } } }),
      isRetryable: false,
    });
    const acts = createActivities({ models: modelsOf(answering(blocked)), connect });
    await expect(env().run(acts.proposeOutcome, { item: SAMPLE })).rejects.toMatchObject({ type: FailureType.GuardrailBlocked, nonRetryable: true });
  });

  it("recordDecision is safe to retry", async () => {
    const acts = createActivities({ models: modelsOf(answering(GOOD)), connect });
    const input = { caseId: "starter-case-1", itemId: SAMPLE.id, outcome: "approved" };
    expect(await env().run(acts.recordDecision, input)).toMatchObject({ repeated: false, calls: [{ ref: "starter:record_decision", outcome: "ok" }] });
    expect(await env().run(acts.recordDecision, { ...input, note: "second attempt" })).toMatchObject({ repeated: true });
    expect(store.get("starter-case-1")).toMatchObject({ itemId: SAMPLE.id, outcome: "approved", note: "" });
    expect(toolCalls.map((c) => c.tool)).toEqual(["record_decision", "record_decision"]);
  });
});
