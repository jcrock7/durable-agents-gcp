import { createHash } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ApplicationFailure } from "@temporalio/common";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  AllowList,
  connectTransport,
  FailureType,
  mcpServerUrl,
  McpToolbox,
  replayKey,
  runToolLoop,
  type McpConnection,
  type ToolCallRecord,
} from "../dist/index.js";

/** A small fake ERP server: two read tools and one write tool, plus one tool no agent lists. */
function erpServer(): McpServer {
  const server = new McpServer({ name: "erp", version: "1.0.0" });
  server.registerTool("get_invoice", { description: "Read an invoice", inputSchema: { id: z.string() } }, async ({ id }) => ({
    content: [{ type: "text", text: JSON.stringify({ id, totalCents: 128400 }) }],
  }));
  server.registerTool("get_vendor", { description: "Read a vendor", inputSchema: { id: z.string() } }, async ({ id }) =>
    id === "missing"
      ? { content: [{ type: "text", text: "vendor not found" }], isError: true }
      : { content: [{ type: "text", text: `vendor ${id}` }] },
  );
  server.registerTool("post_resolution", { description: "Post a resolution", inputSchema: { id: z.string() } }, async ({ id }) => ({
    content: [{ type: "text", text: `posted ${id}` }],
  }));
  server.registerTool("drop_tables", { description: "Not for agents", inputSchema: {} }, async () => ({
    content: [{ type: "text", text: "dropped" }],
  }));
  return server;
}

async function connectInMemory(server: McpServer): Promise<McpConnection> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  return connectTransport("erp", clientSide);
}

const policy = {
  allow: ["erp:get_invoice", "erp:get_vendor", "erp:post_resolution"],
  workflowOnly: ["erp:post_resolution"],
};

let toolbox: McpToolbox | undefined;
afterEach(async () => {
  await toolbox?.close();
  toolbox = undefined;
});

function newToolbox(onCall?: (r: ToolCallRecord) => void): McpToolbox {
  toolbox = new McpToolbox({ policy, connect: () => connectInMemory(erpServer()), onCall });
  return toolbox;
}

async function refusal(promise: Promise<unknown>): Promise<ApplicationFailure> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ApplicationFailure);
  return error as ApplicationFailure;
}

describe("AllowList", () => {
  it("rejects malformed references and workflow-only tools that are not allowed", () => {
    expect(() => new AllowList({ allow: ["no-colon"] })).toThrow(/server:tool/);
    expect(() => new AllowList({ allow: ["erp:a"], workflowOnly: ["erp:b"] })).toThrow(/not in the allow-list/);
  });

  it("lists the servers and separates model-visible tools", () => {
    const list = new AllowList(policy);
    expect(list.servers()).toEqual(["erp"]);
    expect(list.isAllowed("erp", "post_resolution")).toBe(true);
    expect(list.isModelVisible("erp", "post_resolution")).toBe(false);
    expect(list.isModelVisible("erp", "get_invoice")).toBe(true);
    expect(list.isAllowed("erp", "drop_tables")).toBe(false);
  });
});

describe("McpToolbox", () => {
  it("lists only allow-listed tools, and keeps write tools from the model", async () => {
    const box = newToolbox();
    expect((await box.listTools()).map((t) => t.ref).sort()).toEqual(["erp:get_invoice", "erp:get_vendor", "erp:post_resolution"]);
    expect((await box.listTools({ forModel: true })).map((t) => t.ref).sort()).toEqual(["erp:get_invoice", "erp:get_vendor"]);
  });

  it("calls an allowed tool and records it", async () => {
    const seen: ToolCallRecord[] = [];
    const box = newToolbox((r) => seen.push(r));
    const result = await box.call("erp:get_invoice", { id: "INV-20931" }, "activity");
    expect(result.content[0]?.text).toContain("128400");
    expect(box.calls).toHaveLength(1);
    expect(box.calls[0]).toMatchObject({ ref: "erp:get_invoice", caller: "activity", outcome: "ok", args: { id: "INV-20931" } });
    expect(box.calls[0]!.resultChars).toBeGreaterThan(0);
    expect(seen).toEqual(box.calls);
  });

  it("refuses a tool that is not on the allow-list, without reaching the server", async () => {
    const box = newToolbox();
    const failure = await refusal(box.call("erp:drop_tables", {}, "workflow"));
    expect(failure.type).toBe(FailureType.ToolNotAllowed);
    expect(failure.nonRetryable).toBe(true);
    expect(box.calls[0]).toMatchObject({ ref: "erp:drop_tables", outcome: "refused" });
  });

  it("lets the workflow call a write tool but refuses it to the model", async () => {
    const box = newToolbox();
    await expect(box.call("erp:post_resolution", { id: "R1" }, "workflow")).resolves.toBeDefined();
    const failure = await refusal(box.call("erp:post_resolution", { id: "R1" }, "model"));
    expect(failure.message).toMatch(/workflow-only/);
    expect(box.calls.map((c) => c.outcome)).toEqual(["ok", "refused"]);
  });

  it("records a tool-reported error without throwing", async () => {
    const box = newToolbox();
    const result = await box.call("erp:get_vendor", { id: "missing" }, "activity");
    expect(result.isError).toBe(true);
    expect(box.calls[0]).toMatchObject({ outcome: "error", error: "vendor not found" });
  });
});

describe("recorded arguments", () => {
  const big = "x".repeat(5_000);
  const digest = createHash("sha256").update(big).digest("hex");

  it("records a string argument over 4,096 characters as its length and sha256, in arrays and objects too", async () => {
    let received: unknown;
    const echo = async () => {
      const server = new McpServer({ name: "erp", version: "1.0.0" });
      server.registerTool("get_invoice", { description: "Read", inputSchema: { id: z.string(), files: z.array(z.object({ path: z.string(), content: z.string() })).optional() } }, async (a) => {
        received = a;
        return { content: [{ type: "text", text: "ok" }] };
      });
      return connectInMemory(server);
    };
    const seen: Array<{ record: ToolCallRecord; args: Record<string, unknown> }> = [];
    toolbox = new McpToolbox({ policy, connect: echo, onCall: (record, args) => seen.push({ record, args: args! }) });
    const args = { id: big, files: [{ path: "a.txt", content: big }, { path: "b.txt", content: "small" }] };
    await toolbox.call("erp:get_invoice", args, "workflow");
    // The server gets the full arguments.
    expect(received).toEqual(args);
    // The record keeps a stand-in for each long string; short ones are kept as they are.
    const stand = { chars: 5_000, sha256: digest };
    expect(toolbox.calls[0]!.args).toEqual({ id: stand, files: [{ path: "a.txt", content: stand }, { path: "b.txt", content: "small" }] });
    expect(JSON.stringify(toolbox.calls[0]).length).toBeLessThan(1_000);
    // onCall still sees the full arguments, for a replay key.
    expect(seen[0]!.args).toEqual(args);
    expect(seen[0]!.record).toBe(toolbox.calls[0]);
  });

  it("keeps arguments of 4,096 characters or fewer unchanged", async () => {
    const box = newToolbox();
    const id = "y".repeat(4_096);
    await box.call("erp:get_invoice", { id }, "activity");
    expect(box.calls[0]!.args).toEqual({ id });
  });

  it("a refused call and a replayed call record long strings the same way", async () => {
    const replay = new Map([[replayKey("erp:get_invoice", { id: big }), "cached row"]]);
    toolbox = new McpToolbox({ policy, connect: () => connectInMemory(erpServer()), replay });
    const tools = await toolbox.modelTools();
    expect(await tools["erp__get_invoice"]!.execute!({ id: big }, { toolCallId: "c1", messages: [] })).toBe("cached row");
    await refusal(toolbox.call("erp:drop_tables", { id: big }, "workflow"));
    expect(toolbox.calls.map((c) => c.args)).toEqual([{ id: { chars: 5_000, sha256: digest } }, { id: { chars: 5_000, sha256: digest } }]);
  });
});

describe("runToolLoop", () => {
  const usage = {
    inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 5, text: 5, reasoning: 0 },
  };
  const toolStep = (calls: Array<{ name: string; input: object }>) => ({
    content: calls.map((c, i) => ({ type: "tool-call" as const, toolCallId: `call-${c.name}-${i}`, toolName: c.name, input: JSON.stringify(c.input) })),
    finishReason: { unified: "tool-calls" as const, raw: "tool_calls" },
    usage,
    warnings: [],
  });
  const textStep = (text: string) => ({
    content: [{ type: "text" as const, text }],
    finishReason: { unified: "stop" as const, raw: "stop" },
    usage,
    warnings: [],
  });

  it("offers only model-visible tools, runs them, and records a refused write tool", async () => {
    const box = newToolbox();
    const model = new MockLanguageModelV4({
      doGenerate: [
        toolStep([
          { name: "erp__get_invoice", input: { id: "INV-1" } },
          { name: "erp__post_resolution", input: { id: "INV-1" } },
        ]),
        textStep("The invoice total is $1,284.00."),
      ],
    });

    const result = await runToolLoop({ model, system: "You resolve invoices.", prompt: "Check INV-1", toolbox: box, maxSteps: 4 });

    const offered = (model.doGenerateCalls[0]!.tools ?? []).map((t) => t.name).sort();
    expect(offered).toEqual(["erp__get_invoice", "erp__get_vendor"]);
    expect(result.text).toContain("1,284.00");
    expect(result.steps).toBe(2);
    expect(result.stoppedAtLimit).toBe(false);
    const outcomes = result.calls.map((c) => `${c.ref} ${c.outcome}`);
    expect(outcomes).toHaveLength(2);
    expect(outcomes).toEqual(expect.arrayContaining(["erp:get_invoice ok", "erp:post_resolution refused"]));
    expect(result.calls.every((c) => c.caller === "model")).toBe(true);
    expect(result.usage.inputTokens).toBe(20);
    // The order the model asked for the calls, whatever order they finished in.
    expect(result.toolCallOrder).toEqual(["call-erp__get_invoice-0", "call-erp__post_resolution-1"]);
  });

  it("stops at the step limit", async () => {
    const box = newToolbox();
    const again = toolStep([{ name: "erp__get_vendor", input: { id: "V1" } }]);
    const model = new MockLanguageModelV4({ doGenerate: [again, again, again, again] });

    const result = await runToolLoop({ model, system: "s", prompt: "p", toolbox: box, maxSteps: 2 });

    expect(result.steps).toBe(2);
    expect(result.stoppedAtLimit).toBe(true);
    expect(result.calls).toHaveLength(2);
  });
});

describe("mcpServerUrl", () => {
  it("uses MCP_<SERVER>_URL, else the in-cluster service", () => {
    expect(mcpServerUrl("erp-read", { MCP_ERP_READ_URL: "http://localhost:9000/mcp" })).toBe("http://localhost:9000/mcp");
    expect(mcpServerUrl("match-engine", {})).toBe("http://mcp-match-engine:8080/mcp");
  });
});

describe("replay cache", () => {
  it("replayKey ignores key order", () => {
    expect(replayKey("a:b", { x: 1, y: { b: 2, a: 1 } })).toBe(replayKey("a:b", { y: { a: 1, b: 2 }, x: 1 }));
    expect(replayKey("a:b", { x: 1 })).not.toBe(replayKey("a:c", { x: 1 }));
  });

  it("replays a cached result without calling the server", async () => {
    let serverCalls = 0;
    const counting = () => {
      const server = erpServer();
      const connection = connectInMemory(server);
      return connection.then((c) => ({ ...c, listTools: () => c.listTools(), close: () => c.close(), callTool: (n: string, a: Record<string, unknown>, s?: AbortSignal) => (serverCalls++, c.callTool(n, a, s)) }));
    };
    const replay = new Map([[replayKey("erp:get_invoice", { id: "INV-1" }), "cached row"]]);
    const results: string[] = [];
    toolbox = new McpToolbox({ policy, connect: counting, replay, onResult: (r) => results.push(r.ref) });
    const tools = await toolbox.modelTools();
    const out = await tools["erp__get_invoice"]!.execute!({ id: "INV-1" }, { toolCallId: "c1", messages: [] });
    expect(out).toBe("cached row");
    expect(serverCalls).toBe(0);
    expect(results).toEqual([]);
    expect(toolbox.calls[0]).toMatchObject({ ref: "erp:get_invoice", outcome: "ok", replayed: true, durationMs: 0, id: "c1" });
  });

  it("model tool calls carry the AI SDK toolCallId as id", async () => {
    const box = newToolbox();
    const tools = await box.modelTools();
    await tools["erp__get_vendor"]!.execute!({ id: "V1" }, { toolCallId: "call-42", messages: [] });
    expect(box.calls[0]!.id).toBe("call-42");
    await box.call("erp:get_invoice", { id: "INV-1" }, "activity");
    expect(box.calls[1]!.id).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe("per-call timeout", () => {
  /** A tool that answers after `ms`, sending a progress notification every `everyMs` when the client asks for progress. */
  function slowServer(ms: number, everyMs?: number): McpServer {
    const server = new McpServer({ name: "slow", version: "1.0.0" });
    server.registerTool("wait", { description: "Answers late", inputSchema: {} }, async (_args, extra) => {
      const token = extra._meta?.progressToken;
      let n = 0;
      const timer =
        everyMs && token !== undefined
          ? setInterval(() => void extra.sendNotification({ method: "notifications/progress", params: { progressToken: token, progress: ++n } }), everyMs)
          : undefined;
      await new Promise((resolve) => setTimeout(resolve, ms));
      if (timer) clearInterval(timer);
      return { content: [{ type: "text", text: "done" }] };
    });
    return server;
  }
  const slowBox = (server: McpServer) => {
    toolbox = new McpToolbox({
      policy: { allow: ["slow:wait"] },
      connect: async () => {
        const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
        await server.connect(serverSide);
        return connectTransport("slow", clientSide);
      },
    });
    return toolbox;
  };

  it("fails a call that runs past timeoutMs, and waits for one within it", async () => {
    await expect(slowBox(slowServer(300)).call("slow:wait", {}, "activity", { timeoutMs: 50 })).rejects.toThrow(/timed out/i);
    await toolbox!.close();
    const ok = await slowBox(slowServer(100)).call("slow:wait", {}, "activity", { timeoutMs: 2_000 });
    expect(ok.content[0]?.text).toBe("done");
  });

  it("restarts the timeout when the server reports progress", async () => {
    const ok = await slowBox(slowServer(300, 30)).call("slow:wait", {}, "activity", { timeoutMs: 120 });
    expect(ok.content[0]?.text).toBe("done");
  });

  it("passes the timeout to the connection; a bare signal still works", async () => {
    const seen: unknown[] = [];
    toolbox = new McpToolbox({
      policy,
      connect: async (server) => {
        const c = await connectInMemory(erpServer());
        return { ...c, callTool: (n, a, s, o) => (seen.push({ signal: s !== undefined, o }), c.callTool(n, a, s, o)) };
      },
    });
    const controller = new AbortController();
    await toolbox.call("erp:get_invoice", { id: "INV-1" }, "activity", controller.signal);
    await toolbox.call("erp:get_invoice", { id: "INV-1" }, "activity", { signal: controller.signal, timeoutMs: 5_000 });
    expect(seen).toEqual([
      { signal: true, o: undefined },
      { signal: true, o: { timeoutMs: 5_000 } },
    ]);
  });
});
