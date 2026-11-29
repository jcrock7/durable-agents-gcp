# @agents/telemetry

OpenTelemetry tracing for the portal API and the worker ([ADR-0008](../../docs/adr/0008-observability.md), [ADR-0013](../../docs/adr/0013-consolidated-workloads.md)).

Tracing is off unless `OTEL_TRACES_EXPORTER` is set:

| Value | Where | Exports to |
|---|---|---|
| `none` (default) | tests, k3d | nothing; every OpenTelemetry call is a no-op |
| `gcp` | GKE (`platform/k8s/overlays/gke`) | Cloud Trace, with Workload Identity, no collector |
| `otlp` | k3d with `LOCAL_TRACING=jaeger` | `OTEL_EXPORTER_OTLP_ENDPOINT` (the in-cluster Jaeger, `platform/services/jaeger`) |
| `console` | debugging | stdout |

```ts
import { startTelemetry, temporalClientInterceptors, temporalWorkerTelemetry, WORKFLOW_INTERCEPTOR_MODULES } from "@agents/telemetry";

const telemetry = startTelemetry("worker"); // first, before any network call
const { sinks, activityInterceptors } = temporalWorkerTelemetry(telemetry);
// Worker.create({ sinks, interceptors: { activity: activityInterceptors }, ... })
// bundleWorkflowCode({ workflowInterceptorModules: WORKFLOW_INTERCEPTOR_MODULES, ... })
// new Client({ interceptors: temporalClientInterceptors(telemetry), ... })
await telemetry.shutdown(); // on exit, to flush the last spans
```

These are traced:

- outgoing `fetch()` calls made inside a traced request or activity. Each one carries `traceparent`, and calls to LiteLLM also record its routing and cost response headers;
- Temporal workflow starts, signals and updates, and every workflow and activity;
- the spans the code makes itself: the API's request spans (`apps/api/src/tracing.ts`) and MCP tool calls (`packages/agent-kit`).
