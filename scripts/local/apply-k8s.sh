#!/usr/bin/env bash
# Apply the platform to the local k3d cluster (platform/k8s/overlays/local):
# CloudNativePG operator, secrets, namespace and policies, Postgres, Temporal, LiteLLM,
# the agent worker and the docs MCP server (built from this checkout), the ERP MCP servers and
# their synthetic ERP, and the placeholder API behind Traefik.
#
# Usage: scripts/local/apply-k8s.sh [diff]
#   LOCAL_MODELS=flash-lite|full|mock   which models LiteLLM serves (default flash-lite)
#   LOCAL_TRACING=off|jaeger            jaeger: run Jaeger and send the API's and worker's traces to it (default off)
source "$(dirname "${BASH_SOURCE[0]}")/../lib/common.sh"
source "$(dirname "${BASH_SOURCE[0]}")/../lib/k8s.sh"

refuse_root
require_cmd kubectl jq docker
load_env

CLUSTER="${K3D_CLUSTER_NAME:-agents-local}"
OVERLAY="${REPO_ROOT}/platform/k8s/overlays/local"
# Your gcloud ADC by default; GOOGLE_APPLICATION_CREDENTIALS wins when set (the weekly eval workflow
# sets it to a keyless Workload Identity Federation credential, .github/workflows/evals-weekly.yml).
ADC_FILE="${GOOGLE_APPLICATION_CREDENTIALS:-${HOME}/.config/gcloud/application_default_credentials.json}"

ctx="$(kubectl config current-context 2>/dev/null || true)"
[[ "$ctx" == "k3d-${CLUSTER}" ]] || die "kubectl context is '${ctx}', expected 'k3d-${CLUSTER}'. Run scripts/local/k3d-up.sh"

# Values for the overlay (gitignored).
[[ -n "${PROJECT_ID:-}" && "$PROJECT_ID" != "your-project-id" ]] \
  || warn "PROJECT_ID not set in .env: LiteLLM won't be able to call Vertex AI"
case "${LOCAL_MODELS:=flash-lite}" in
  flash-lite) fast=vertex_ai/gemini-3.5-flash-lite; smart=vertex_ai/gemini-3.5-flash-lite ;;
  full)       fast=vertex_ai/gemini-3.5-flash-lite; smart=vertex_ai/gemini-3.5-flash ;;
  mock)       fast=mock/fast;                       smart=mock/smart ;;
  *) die "LOCAL_MODELS must be flash-lite, full or mock (got '${LOCAL_MODELS}')" ;;
esac
{
  printf 'VERTEX_PROJECT=%s\n' "${PROJECT_ID:-unset}"
  printf 'LITELLM_FAST_MODEL=%s\nLITELLM_SMART_MODEL=%s\n' "$fast" "$smart"
  printf 'MOCK_LATENCY_SECONDS=%s\nMOCK_FAILURE_RATE=%s\n' "${MOCK_LATENCY_SECONDS:-2}" "${MOCK_FAILURE_RATE:-0}"
} > "${OVERLAY}/local.env"
log "models (LOCAL_MODELS=${LOCAL_MODELS}): fast=${fast}, smart=${smart}"
case "${LOCAL_TRACING:=off}" in
  off | jaeger) ;;
  *) die "LOCAL_TRACING must be off or jaeger (got '${LOCAL_TRACING}')" ;;
esac

# Build the worker image from this checkout and push it to the k3d registry (writes images.env).
"${REPO_ROOT}/scripts/local/build-push.sh" worker
"${REPO_ROOT}/scripts/local/build-push.sh" mcp-docs
"${REPO_ROOT}/scripts/local/build-push.sh" mcp-match-engine
"${REPO_ROOT}/scripts/local/build-push.sh" mcp-osv
"${REPO_ROOT}/scripts/local/build-push.sh" mcp-github
"${REPO_ROOT}/scripts/local/build-push.sh" mcp-sandbox-runner
# create-agent: build-push
"${REPO_ROOT}/scripts/local/build-push.sh" sandbox-image
"${REPO_ROOT}/scripts/local/build-push.sh" api

if [[ "${1:-}" == "diff" ]]; then
  write_sandbox_env "$OVERLAY"
  kubectl diff -k "${REPO_ROOT}/platform/sandbox" || true
  kubectl diff -k "$OVERLAY" || true
  exit 0
fi

install_cnpg_operator
kubectl create namespace "$NS" --dry-run=client -o yaml | kubectl apply -f - >/dev/null
ensure_platform_secrets local
ensure_erp_secrets
ensure_finops_secrets
ensure_github_token env

if [[ -f "$ADC_FILE" ]]; then
  kubectl -n "$NS" create secret generic gcp-adc --from-file=adc.json="$ADC_FILE" \
    --dry-run=client -o yaml | kubectl apply -f - >/dev/null
else
  warn "no Application Default Credentials at $ADC_FILE: run 'gcloud auth application-default login' for LiteLLM to reach Vertex AI"
fi

ensure_sandbox "$OVERLAY"
kubectl apply -k "$OVERLAY"

# Tracing (ADR-0008). The API and worker read the ConfigMap "telemetry" if it exists; it comes
# with Jaeger (platform/services/jaeger). Pods only read it at start, so restart them on a change.
JAEGER="${REPO_ROOT}/platform/services/jaeger"
had_tracing=$(kubectl -n "$NS" get configmap telemetry -o name 2>/dev/null || true)
if [[ "$LOCAL_TRACING" == jaeger ]]; then
  kubectl apply -k "$JAEGER"
  [[ -n "$had_tracing" ]] || kubectl -n "$NS" rollout restart deployment/api deployment/worker
else
  kubectl delete -k "$JAEGER" --ignore-not-found >/dev/null
  [[ -z "$had_tracing" ]] || kubectl -n "$NS" rollout restart deployment/api deployment/worker
fi
kubectl -n "$NS" rollout status deployment/api --timeout=2m
wait_for_services
wait_for_mcp
load_erp
load_finops
ensure_litellm_ui_admin
ensure_litellm_agent_keys
ensure_litellm_portal_key
wait_for_worker
ensure_temporal_retention
ensure_cve_sweep_schedule

log "ready:"
log "  app:          curl http://localhost/"
log "  Temporal UI:  kubectl -n $NS port-forward svc/temporal 8233:8233  ->  http://localhost:8233"
log "  LiteLLM:      kubectl -n $NS port-forward svc/litellm 4000:4000  (key: kubectl -n $NS get secret litellm -o jsonpath='{.data.master-key}' | base64 -d)"
[[ "$LOCAL_TRACING" != jaeger ]] || log "  Traces:       kubectl -n $NS port-forward svc/jaeger 16686:16686  ->  http://localhost:16686"
log "  Run an agent: agents/general/research-summarize/README.md"
