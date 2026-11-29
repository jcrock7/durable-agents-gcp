// OpenTelemetry tracing for the API and the worker (ADR-0008, amended by ADR-0013).
//
// Off unless OTEL_TRACES_EXPORTER names an exporter, so k3d and the tests run exactly as before:
//   OTEL_TRACES_EXPORTER   none (default) | gcp (Cloud Trace, GKE) | otlp (OTLP/HTTP, e.g. Jaeger) | console
//   OTEL_EXPORTER_OTLP_ENDPOINT  for otlp; read by the OTLP exporter itself (default http://localhost:4318)
//   OTEL_SERVICE_NAME      overrides the service name the process passes in
//
// What is traced, once on:
//   - outgoing fetch() calls (undici): the worker's calls to LiteLLM and to the MCP servers, with a
//     W3C traceparent header so LiteLLM can join the trace, and LiteLLM's routing and cost response
//     headers as span attributes. Calls outside a traced request or activity are not traced, so
//     background polling doesn't produce a root span per poll.
//   - Temporal: workflow start and signals/updates from the API, and every workflow, activity and
//     update on the worker (temporalWorkerTelemetry, temporalClientInterceptors).
//   - spans the code makes itself with @opentelemetry/api (the API's request spans, MCP tool calls).
import { createRequire } from "node:module";
import { hostname } from "node:os";
import { trace, type Tracer } from "@opentelemetry/api";
import type { Context as ActivityContext } from "@temporalio/activity";
import { TraceExporter } from "@google-cloud/opentelemetry-cloud-trace-exporter";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { registerInstrumentations } from "@opentelemetry/instrumentation";
import { UndiciInstrumentation } from "@opentelemetry/instrumentation-undici";
import { Resource } from "@opentelemetry/resources";
import { BatchSpanProcessor, ConsoleSpanExporter, NoopSpanProcessor, type SpanExporter, type SpanProcessor } from "@opentelemetry/sdk-trace-base";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import { ATTR_SERVICE_NAME } from "@opentelemetry/semantic-conventions";
import { OpenTelemetryWorkflowClientInterceptor } from "@temporalio/interceptors-opentelemetry/lib/client";
import { makeWorkflowExporter, OpenTelemetryActivityInboundInterceptor, OpenTelemetryActivityOutboundInterceptor } from "@temporalio/interceptors-opentelemetry/lib/worker";

export type TraceExporterName = "none" | "gcp" | "otlp" | "console";

export interface TelemetryConfig {
  exporter: TraceExporterName;
  serviceName: string;
}

const EXPORTERS: readonly TraceExporterName[] = ["none", "gcp", "otlp", "console"];

/**
 * Read the tracing settings. An unknown exporter name throws, so a misspelt setting fails the pod at
 * start rather than silently tracing nothing.
 */
export function telemetryConfig(serviceName: string, env: NodeJS.ProcessEnv = process.env): TelemetryConfig {
  const raw = (env.OTEL_TRACES_EXPORTER ?? "").trim().toLowerCase() || "none";
  if (!EXPORTERS.includes(raw as TraceExporterName)) {
    throw new Error(`OTEL_TRACES_EXPORTER must be one of ${EXPORTERS.join(", ")} (got '${env.OTEL_TRACES_EXPORTER}')`);
  }
  return { exporter: raw as TraceExporterName, serviceName: env.OTEL_SERVICE_NAME?.trim() || serviceName };
}

/**
 * LiteLLM response headers kept on the span of each model call: which deployment answered,
 * whether it fell back, and what it cost. Never the request or response body.
 */
export const LITELLM_RESPONSE_HEADERS = [
  "x-litellm-model-id",
  "x-litellm-model-api-base",
  "x-litellm-response-cost",
  "x-litellm-attempted-fallbacks",
  "x-litellm-call-id",
];

export interface Telemetry {
  enabled: boolean;
  config: TelemetryConfig;
  resource: Resource;
  /** Receives every finished span, including the worker's workflow spans (through the sink). A no-op when off. */
  spanProcessor: SpanProcessor;
  /** Flush and stop. Call on shutdown so the last spans are not lost. */
  shutdown(): Promise<void>;
}

/**
 * Start tracing for this process, once, before anything else makes network calls. When the
 * exporter is "none" nothing is registered and every OpenTelemetry API call stays a no-op.
 */
export function startTelemetry(serviceName: string, env: NodeJS.ProcessEnv = process.env, exporterOverride?: SpanExporter): Telemetry {
  const config = telemetryConfig(serviceName, env);
  const resource = new Resource({
    [ATTR_SERVICE_NAME]: config.serviceName,
    "service.namespace": "durable-agents",
    "service.instance.id": hostname(),
  });
  if (config.exporter === "none" && !exporterOverride) {
    return { enabled: false, config, resource, spanProcessor: new NoopSpanProcessor(), shutdown: async () => {} };
  }

  const spanProcessor = new BatchSpanProcessor(exporterOverride ?? createExporter(config.exporter as Exclude<TraceExporterName, "none">));
  const provider = new NodeTracerProvider({ resource, spanProcessors: [spanProcessor] });
  // Global tracer provider, W3C trace-context propagation and the async-local-storage context manager.
  provider.register();
  const unregister = registerInstrumentations({
    tracerProvider: provider,
    instrumentations: [
      new UndiciInstrumentation({
        requireParentforSpans: true,
        headersToSpanAttributes: { responseHeaders: LITELLM_RESPONSE_HEADERS },
      }),
    ],
  });
  return {
    enabled: true,
    config,
    resource,
    spanProcessor,
    async shutdown() {
      unregister();
      await provider.shutdown();
    },
  };
}

function createExporter(name: Exclude<TraceExporterName, "none">): SpanExporter {
  switch (name) {
    // Workload Identity supplies the credentials and the metadata server the project; no keys.
    // resourceFilter: keep service.name (api, worker) as a label, so a trace shows which process made each span.
    case "gcp":
      return new TraceExporter({ resourceFilter: /^service\./ });
    case "otlp":
      return new OTLPTraceExporter();
    case "console":
      return new ConsoleSpanExporter();
  }
}

/** The tracer for spans this repo's code makes itself. */
export function tracer(name = "durable-agents"): Tracer {
  return trace.getTracer(name);
}

const require = createRequire(import.meta.url);

/**
 * The Temporal workflow interceptor module, bundled into every agent's workflow code. It traces
 * each workflow and passes the context to the activities it schedules. It is bundled whether or
 * not tracing is on (bundles are built into the image), and exports through a sink that is a
 * no-op when tracing is off.
 */
export const WORKFLOW_INTERCEPTOR_MODULES: string[] = [require.resolve("@temporalio/interceptors-opentelemetry/lib/workflow-interceptors")];

/**
 * Worker options for tracing: the workflow-span sink (always registered, because the bundled
 * workflow interceptor calls it) and, when on, the activity interceptors that continue the trace.
 */
export interface TemporalWorkerTelemetry {
  sinks: { exporter: ReturnType<typeof makeWorkflowExporter> };
  activityInterceptors: Array<(ctx: ActivityContext) => { inbound: OpenTelemetryActivityInboundInterceptor; outbound: OpenTelemetryActivityOutboundInterceptor }>;
}

export function temporalWorkerTelemetry(telemetry: Telemetry): TemporalWorkerTelemetry {
  return {
    sinks: { exporter: makeWorkflowExporter(telemetry.spanProcessor, telemetry.resource) },
    activityInterceptors: telemetry.enabled
      ? [
          (ctx: ActivityContext) => ({
            inbound: new OpenTelemetryActivityInboundInterceptor(ctx),
            outbound: new OpenTelemetryActivityOutboundInterceptor(ctx),
          }),
        ]
      : [],
  };
}

/** Temporal client interceptors for a process that starts or signals workflows (the API). Empty when off. */
export function temporalClientInterceptors(telemetry: Telemetry): { workflow: OpenTelemetryWorkflowClientInterceptor[] } {
  return { workflow: telemetry.enabled ? [new OpenTelemetryWorkflowClientInterceptor()] : [] };
}
