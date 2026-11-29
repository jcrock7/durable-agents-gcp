// The portal API process: JSON under /api, the built web UI everywhere else (ADR-0013).
//   TEMPORAL_ADDRESS   default temporal:7233
//   LITELLM_BASE_URL   default http://litellm:4000
//   LITELLM_VIEWER_KEY a LiteLLM key with the proxy_admin_viewer role: reads spend, can't spend
//   POD_NAMESPACE      for the Kubernetes API (default agents)
//   WEB_DIR            built web UI (default ../web next to dist)
//   SKILLS_DIR         agents' skills, <dir>/<agentId>/<skill>/SKILL.md (default ../skills next to dist)
//   EVALS_DIR          agents' eval sets and run records, <dir>/<agentId>/{sets.json,runs/} (default ../evals next to dist)
//   PORTAL_LOCAL_USER  who is signed in when there is no IAP header (local development)
//   PORTAL_MANUAL_COST_PER_CASE_USD  what a case costs to work by hand; unset hides the comparison
//   DEMO_CONTROLS      "true" adds /api/demo/* (sample case, kill worker); needs ERP_DEMO_URL
//   ERP_DEMO_URL       postgres:// URL of the erp database as the erp_demo role
//   TEMPORAL_UI_URL    Temporal Web UI base URL, linked from the Live Run drawer (optional)
//   IAP_PROJECT_NUMBER Google Cloud project number. Set on GKE: every request must then carry a valid
//                      Identity-Aware Proxy token for this project (all but /healthz). Unset: no check (local).
//   PORT               default 8080
//   OTEL_TRACES_EXPORTER  none (default), gcp, otlp or console: tracing (packages/telemetry)
import { fileURLToPath } from "node:url";
import { startTelemetry, temporalClientInterceptors } from "@agents/telemetry";
import { buildApp } from "./app.js";
import { pgErpDemoSource } from "./demo.js";
import { iapVerifier } from "./iap.js";
import { kubernetesSource, litellmSource, temporalSource } from "./sources.js";

// Tracing first, before any client makes a network call.
const telemetry = startTelemetry("api");

const demo = process.env.DEMO_CONTROLS === "true";
if (demo && !process.env.ERP_DEMO_URL) throw new Error("DEMO_CONTROLS=true needs ERP_DEMO_URL");

const app = buildApp({
  temporal: await temporalSource(process.env.TEMPORAL_ADDRESS ?? "temporal:7233", process.env.TEMPORAL_NAMESPACE ?? "default", temporalClientInterceptors(telemetry)),
  litellm: litellmSource(process.env.LITELLM_BASE_URL ?? "http://litellm:4000", process.env.LITELLM_VIEWER_KEY),
  kubernetes: kubernetesSource(process.env.POD_NAMESPACE ?? "agents"),
  webDir: process.env.WEB_DIR ?? fileURLToPath(new URL("../web/", import.meta.url)),
  localUser: process.env.PORTAL_LOCAL_USER,
  skillsDir: process.env.SKILLS_DIR ?? fileURLToPath(new URL("../skills/", import.meta.url)),
  evalsDir: process.env.EVALS_DIR ?? fileURLToPath(new URL("../evals/", import.meta.url)),
  manualCostPerCaseUsd: Number(process.env.PORTAL_MANUAL_COST_PER_CASE_USD) > 0 ? Number(process.env.PORTAL_MANUAL_COST_PER_CASE_USD) : undefined,
  demo: demo ? { erp: pgErpDemoSource(process.env.ERP_DEMO_URL!) } : undefined,
  temporalUiUrl: process.env.TEMPORAL_UI_URL || undefined,
  // Throws on a value that is not a number, so a broken deployment fails to start rather than run open.
  iap: process.env.IAP_PROJECT_NUMBER ? iapVerifier({ projectNumber: process.env.IAP_PROJECT_NUMBER }) : undefined,
  tracing: telemetry.enabled,
});

await app.listen({ host: "0.0.0.0", port: Number(process.env.PORT ?? 8080) });
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => void app.close().then(() => telemetry.shutdown()).then(() => process.exit(0)));
}
