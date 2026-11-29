#!/usr/bin/env bash
# Scenario 5: one trace per run. Finds the trace of a research run started through the portal API
# and checks that it spans the API request, the Temporal workflow and activity, and the call to the
# LiteLLM gateway (ADR-0008; the gateway's own spans are not exported, so the gateway shows as the
# worker's client span with LiteLLM's routing and cost headers).
#
# Usage: scripts/verify/05-trace.sh [workflow-id]
#   k3d:  needs LOCAL_TRACING=jaeger (scripts/local/apply-k8s.sh). With no argument it starts a run
#         through the API (port-forward) and approves it.
#   GKE:  traces go to Cloud Trace. The API is behind IAP, so start a research brief in the portal,
#         approve it, then pass its workflow ID (research-…). Needs gcloud signed in to PROJECT_ID.
source "$(dirname "${BASH_SOURCE[0]}")/../lib/common.sh"
source "$(dirname "${BASH_SOURCE[0]}")/../lib/k8s.sh"
source "$(dirname "${BASH_SOURCE[0]}")/../lib/verify.sh"

refuse_root
require_cmd curl
verify_preflight
load_env >/dev/null 2>&1 || true

exporter="$(kubectl -n "$NS" exec deploy/worker -c worker -- printenv OTEL_TRACES_EXPORTER 2>/dev/null || true)"
case "$exporter" in
  otlp) backend=jaeger ;;
  gcp) backend=cloudtrace ;;
  *) fail "tracing is off on this cluster (OTEL_TRACES_EXPORTER='${exporter}'): on k3d, re-run LOCAL_TRACING=jaeger scripts/local/apply-k8s.sh" ;;
esac
log "trace backend: ${backend}"

pids=()
trap 'kill "${pids[@]}" 2>/dev/null || true' EXIT
port_forward() { # <service> <local port> <remote port>
  kubectl -n "$NS" port-forward "svc/$1" "$2:$3" >/dev/null 2>&1 &
  pids+=("$!")
  for _ in $(seq 1 30); do (exec 3<>"/dev/tcp/127.0.0.1/$2") 2>/dev/null && return 0; sleep 0.5; done
  die "port-forward to $1 did not open"
}

id="${1:-}"
if [[ -z "$id" ]]; then
  [[ "$backend" == jaeger ]] || die "on GKE, pass the workflow ID of a research brief started in the portal (the API is behind IAP)"
  port_forward api 18080 8080
  log "starting a research brief through the portal API"
  id="$(curl -sSf -X POST http://127.0.0.1:18080/api/demo/research-brief -H 'content-type: application/json' \
    -d '{"question":"How did the Apollo Guidance Computer influence modern computing?"}' | jq -r .workflowId)" \
    || fail "the API refused to start a research brief (DEMO_CONTROLS on? kubectl -n $NS logs deploy/api)"
  wait_for_stage "$id" awaiting_review 300 || fail "${id} did not reach review: stage '$(research_stage "$id")'"
  approve_research "$id" || fail "could not approve ${id}"
fi
wait_until_closed "$id" 120 || fail "${id} is still running; approve it so its workflow span ends"
log "run ${id}: $(workflow_status "$id")"

# Fetch the trace as [{name, service, attrs}], retrying while the exporters flush (Cloud Trace can take a minute).
spans="[]"
for _ in $(seq 1 24); do
  if [[ "$backend" == jaeger ]]; then
    (exec 3<>/dev/tcp/127.0.0.1/16686) 2>/dev/null || port_forward jaeger 16686 16686
    tags="$(jq -rn --arg id "$id" '{temporalWorkflowId: $id} | tojson | @uri')"
    spans="$(curl -sSf "http://127.0.0.1:16686/api/traces?service=api&tags=${tags}&lookback=2h&limit=5" | jq -c '
      [.data[]? as $t | $t.spans[] | {trace: .traceID, name: .operationName, service: $t.processes[.processID].serviceName,
        attrs: ((.tags // []) | map({(.key): (.value | tostring)}) | add // {})}]')" || spans="[]"
  else
    project="${PROJECT_ID:-$(gcloud config get-value project 2>/dev/null)}"
    [[ -n "$project" ]] || die "set PROJECT_ID in .env"
    spans="$(curl -sSf -G "https://cloudtrace.googleapis.com/v1/projects/${project}/traces" \
      -H "Authorization: Bearer $(gcloud auth print-access-token)" \
      --data-urlencode "filter=temporalWorkflowId:${id}" --data-urlencode view=COMPLETE \
      --data-urlencode "startTime=$(date -u -d '-6 hours' +%Y-%m-%dT%H:%M:%SZ)" | jq -c '
      [.traces[]? as $t | $t.spans[] | {trace: $t.traceId, name, service: (.labels["service.name"] // ""), attrs: (.labels // {})}]')" || spans="[]"
  fi
  # Wait for the activity spans too, not just the API's.
  [[ "$(jq '[.[] | select(.name | startswith("RunActivity:"))] | length' <<<"$spans")" -gt 0 ]] && break
  sleep 5
done
[[ "$(jq length <<<"$spans")" -gt 0 ]] || fail "no trace found for ${id} in ${backend}"

traces="$(jq -r '[.[].trace] | unique | length' <<<"$spans")"
has() { jq -e "$1" <<<"$spans" >/dev/null; }
missing=()
has 'any(.[]; .name | test("^POST /api/"))'              || missing+=("API request (POST /api/…)")
has 'any(.[]; .name | startswith("StartWorkflow:"))'      || missing+=("StartWorkflow")
has 'any(.[]; .name | startswith("RunWorkflow:"))'        || missing+=("RunWorkflow")
has 'any(.[]; .name | startswith("RunActivity:"))'        || missing+=("RunActivity")
has 'any(.[]; .attrs | keys | any(test("x-litellm")))'    || missing+=("LiteLLM call (span with x-litellm response headers)")
((traces == 1)) || missing+=("a single trace (found ${traces})")

evidence "run:       ${id}"
evidence "trace:     $(jq -r '.[0].trace' <<<"$spans"), $(jq length <<<"$spans") spans from $(jq -r '[.[].service | select(. != "")] | unique | join(", ")' <<<"$spans")"
evidence "spans:     $(jq -r '[.[].name] | group_by(.) | map("\(.[0]) ×\(length)") | join("; ")' <<<"$spans" | head -c 600)"
model="$(jq -r '[.[] | .attrs["http.response.header.x-litellm-model-id"] // empty] | first // ""' <<<"$spans")"
[[ -z "$model" ]] || evidence "gateway:   answered by LiteLLM deployment ${model}"
((${#missing[@]} == 0)) || fail "the trace is missing: ${missing[*]}"
pass "end-to-end trace: one trace spans the API, the workflow, its activities and the gateway call"
