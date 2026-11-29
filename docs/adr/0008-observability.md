# ADR-0008: Observability — OpenTelemetry to Cloud Trace/Logging; Langfuse deferred

- **Status:** Accepted — amended by [ADR-0013](0013-consolidated-workloads.md) (direct export, no collector); tracing implemented 2026-11-29 (see [Implementation](#implementation-tracing-2026-11-29))
- **Date:** 2026-11-17

## Context

Demos and debugging need traces that follow one agent run across the UI, API, Temporal workflow, gateway and model call, plus per-run token and cost data. The observability stack must not outweigh the app on a cluster that's torn down after each session.

## Decision

- Instrument UI, API and workers with **OpenTelemetry**, propagating trace context into Temporal (the SDK's OpenTelemetry interceptors).
- **GKE:** export to **Cloud Trace**, **Cloud Logging** and **Cloud Monitoring** (Google-managed, nothing to host).
- **Local:** export to a local Jaeger container (optional).
- Cost and token data per run come from LiteLLM spend logs ([ADR-0005](0005-llm-gateway-litellm.md)).
- **Deferred:** **Langfuse** for LLM-specific tracing, prompt management and scoring — added once the core stack is stable.

## Alternatives considered

| Option | Why not (for now) |
|---|---|
| Langfuse now | Excellent LLM tracing, but v3 needs ClickHouse, Redis and object storage — heavy for an ephemeral cluster |
| Arize Phoenix | Good open-source LLM tracing; similar tradeoff, Python-centric |
| Prometheus + Grafana + Tempo in-cluster | More to run; Google Cloud Observability is already included with GKE |

## Consequences

- **Positive:** Vendor-neutral instrumentation; managed backends with no extra pods; one trace per agent run is a strong demo.
- **Negative / risks:** Cloud Trace has fewer LLM-specific views (prompts, scores) until Langfuse is added.
- **Revisit when:** Evals and prompt iteration need richer LLM traces — add Langfuse via OpenTelemetry.

## Implementation: tracing (2026-11-29)

Tracing is in [`packages/telemetry`](../../packages/telemetry), used by the API and the worker.

- **Off unless configured.** `OTEL_TRACES_EXPORTER` is `none` (default), `gcp` (Cloud Trace), `otlp` (OTLP/HTTP, for Jaeger) or `console`. With it off, nothing is registered and every OpenTelemetry call is a no-op. The API and worker read it from an optional ConfigMap `telemetry`.
- **GKE:** the `gke` overlay sets `gcp`. Spans go straight to Cloud Trace with Workload Identity. The `api` and `worker` service accounts already hold `roles/cloudtrace.agent` (foundation Terraform). No collector pod, as ADR-0013 decided.
- **k3d:** `LOCAL_TRACING=jaeger scripts/local/apply-k8s.sh` adds a Jaeger pod (in-memory, [`platform/services/jaeger`](../../platform/services/jaeger)) and sets `otlp`. Off by default.
- **What one run's trace holds:**
  - the API request (`GET /api/...`, route and path only: no user, query string or body);
  - Temporal's spans (`StartWorkflow`, `RunWorkflow`, `StartActivity`, `RunActivity`, signals and updates), from `@temporalio/interceptors-opentelemetry`; its workflow interceptor is bundled into every agent's workflow code;
  - one `mcp <server>:<tool>` span per tool call (agent-kit), with caller and outcome but no arguments or results;
  - an HTTP client span for each call to LiteLLM and to the MCP servers (fetch instrumentation), which carries a W3C `traceparent` header. On calls to LiteLLM, the span also records the gateway's routing and cost response headers (`x-litellm-model-id`, `x-litellm-response-cost`, `x-litellm-attempted-fallbacks`, …).
- **The OpenTelemetry JS 1.x line is pinned on purpose.** `@temporalio/interceptors-opentelemetry` 1.25 is built on it. Upstream marks 1.x deprecated. Move to 2.x together with a Temporal SDK upgrade.
- **The gateway's own spans are not exported (decision).** LiteLLM 1.106.6 reads the incoming `traceparent` and has an OpenTelemetry callback; both were checked in its source. Its exporter, however, can only send OTLP without Google authentication. On GKE it would need a collector, which ADR-0013 rules out, so the callback stays off. The gateway appears in the trace as the worker's client span, with its routing and cost headers. The Vertex AI call happens inside the gateway, so it is not a separate span.
  - Revisit when a collector is added for another reason, or LiteLLM can export to Cloud Trace directly.
