import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { trace } from "@opentelemetry/api";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace-base";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LITELLM_RESPONSE_HEADERS, startTelemetry, telemetryConfig, temporalClientInterceptors, temporalWorkerTelemetry, WORKFLOW_INTERCEPTOR_MODULES } from "../dist/index.js";

describe("telemetryConfig", () => {
  it("is off unless an exporter is named", () => {
    expect(telemetryConfig("api", {})).toEqual({ exporter: "none", serviceName: "api" });
    expect(telemetryConfig("api", { OTEL_TRACES_EXPORTER: "" }).exporter).toBe("none");
    expect(telemetryConfig("api", { OTEL_TRACES_EXPORTER: " GCP " }).exporter).toBe("gcp");
    expect(telemetryConfig("api", { OTEL_TRACES_EXPORTER: "otlp" }).exporter).toBe("otlp");
  });

  it("refuses an exporter it doesn't know, so a typo fails the pod instead of tracing nothing", () => {
    expect(() => telemetryConfig("api", { OTEL_TRACES_EXPORTER: "jaeger" })).toThrow(/OTEL_TRACES_EXPORTER must be one of/);
  });

  it("lets OTEL_SERVICE_NAME override the service name", () => {
    expect(telemetryConfig("api", { OTEL_SERVICE_NAME: "portal" }).serviceName).toBe("portal");
  });
});

describe("startTelemetry, off", () => {
  it("registers nothing and adds no Temporal interceptors", async () => {
    const telemetry = startTelemetry("api", {});
    expect(telemetry.enabled).toBe(false);
    expect(temporalClientInterceptors(telemetry).workflow).toEqual([]);
    const worker = temporalWorkerTelemetry(telemetry);
    expect(worker.activityInterceptors).toEqual([]);
    // The bundled workflow interceptor always calls the sink, so it is registered even when off.
    expect(worker.sinks.exporter).toBeDefined();
    expect(trace.getTracer("t").startSpan("x").spanContext().traceFlags).toBe(0); // no-op tracer
    await telemetry.shutdown();
  });

  it("points at the Temporal workflow interceptor module for bundling", () => {
    expect(WORKFLOW_INTERCEPTOR_MODULES).toHaveLength(1);
    expect(WORKFLOW_INTERCEPTOR_MODULES[0]).toMatch(/interceptors-opentelemetry.+workflow-interceptors/);
  });
});

describe("startTelemetry, on", () => {
  const exporter = new InMemorySpanExporter();
  // Started in beforeAll, not here: describe bodies run before any test, and the "off" tests must
  // see no registered provider.
  let telemetry: ReturnType<typeof startTelemetry>;
  beforeAll(() => {
    telemetry = startTelemetry("worker", {}, exporter);
  });
  const seen: IncomingHttpHeaders[] = [];
  const server = createServer((req, res) => {
    seen.push(req.headers);
    res.writeHead(200, { "content-type": "application/json", "x-litellm-response-cost": "0.00012", "x-other": "kept out" });
    res.end("{}");
  });
  afterAll(async () => {
    server.close();
    await telemetry.shutdown();
  });

  it("adds the Temporal interceptors", () => {
    expect(telemetry.enabled).toBe(true);
    expect(temporalClientInterceptors(telemetry).workflow).toHaveLength(1);
    expect(temporalWorkerTelemetry(telemetry).activityInterceptors).toHaveLength(1);
  });

  it("traces fetch() inside a span: sends traceparent and keeps LiteLLM's cost header", async () => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/chat/completions`;

    // Outside any span: not traced (background polling must not make a root span per poll).
    await (await fetch(url)).text();
    expect(seen[0]?.traceparent).toBeUndefined();

    const traceId = await trace.getTracer("test").startActiveSpan("activity", async (span) => {
      await (await fetch(url, { method: "POST", body: "{}" })).text();
      span.end();
      return span.spanContext().traceId;
    });
    expect(seen[1]?.traceparent).toMatch(new RegExp(`^00-${traceId}-[0-9a-f]{16}-01$`));

    await telemetry.spanProcessor.forceFlush();
    const client = exporter.getFinishedSpans().find((s) => s.name === "POST");
    expect(client?.spanContext().traceId).toBe(traceId);
    expect(client?.attributes["http.response.header.x-litellm-response-cost"]).toBe("0.00012");
    expect(Object.keys(client?.attributes ?? {}).some((k) => k.includes("x-other"))).toBe(false);
    expect(LITELLM_RESPONSE_HEADERS).toContain("x-litellm-response-cost");
  });
});
