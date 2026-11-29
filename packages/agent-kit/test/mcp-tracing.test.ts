// Tool calls make one span each when a tracer provider is registered (packages/telemetry does it
// in the worker). Its own file: registering a global provider must not leak into other tests.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { context, SpanStatusCode, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { afterAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { connectTransport, McpToolbox } from "../dist/index.js";

const exporter = new InMemorySpanExporter();
const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
trace.setGlobalTracerProvider(provider);
context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());

afterAll(async () => {
  await provider.shutdown();
  trace.disable();
  context.disable();
});

function erp(): McpServer {
  const server = new McpServer({ name: "erp", version: "1.0.0" });
  server.registerTool("get_invoice", { description: "Read an invoice", inputSchema: { id: z.string() } }, async ({ id }) =>
    id === "missing" ? { content: [{ type: "text", text: "not found" }], isError: true } : { content: [{ type: "text", text: `invoice ${id}` }] },
  );
  server.registerTool("post_resolution", { description: "Write", inputSchema: { id: z.string() } }, async () => ({ content: [{ type: "text", text: "ok" }] }));
  return server;
}

const box = new McpToolbox({
  policy: { allow: ["erp:get_invoice", "erp:post_resolution"], workflowOnly: ["erp:post_resolution"] },
  connect: async () => {
    const [client, server] = InMemoryTransport.createLinkedPair();
    await erp().connect(server);
    return connectTransport("erp", client);
  },
});
afterAll(() => box.close());

const span = (name: string) => exporter.getFinishedSpans().filter((s) => s.name === name);

describe("McpToolbox tracing", () => {
  it("records one span per call, under the caller's span, without arguments or results", async () => {
    const parentTraceId = await trace.getTracer("test").startActiveSpan("activity", async (parent) => {
      await box.call("erp:get_invoice", { id: "INV-1" }, "activity");
      parent.end();
      return parent.spanContext().traceId;
    });
    const [call] = span("mcp erp:get_invoice");
    expect(call?.spanContext().traceId).toBe(parentTraceId);
    expect(call?.attributes).toMatchObject({ "mcp.server": "erp", "mcp.tool": "get_invoice", "mcp.caller": "activity", "mcp.outcome": "ok" });
    expect(JSON.stringify(call?.attributes)).not.toContain("INV-1");
  });

  it("marks a tool-reported error and a refused call as errors", async () => {
    exporter.reset();
    await box.call("erp:get_invoice", { id: "missing" }, "activity");
    await expect(box.call("erp:post_resolution", { id: "x" }, "model")).rejects.toThrow(/workflow-only/);
    const [reported] = span("mcp erp:get_invoice");
    const [refused] = span("mcp erp:post_resolution");
    expect(reported?.attributes["mcp.outcome"]).toBe("error");
    expect(reported?.status.code).toBe(SpanStatusCode.ERROR);
    expect(refused?.attributes["mcp.outcome"]).toBe("refused");
    expect(refused?.status.code).toBe(SpanStatusCode.ERROR);
  });
});
