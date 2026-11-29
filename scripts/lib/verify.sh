#!/usr/bin/env bash
# Helpers for the verification scenarios (scripts/verify). Source after common.sh and k8s.sh.
# Everything goes through kubectl to the in-cluster names, so the same scripts run on k3d and GKE:
# the Temporal CLI in pod temporal-0, and Python in the LiteLLM pod for gateway calls.

VERIFY_PREFIX="verify"

# The Temporal CLI inside the Temporal pod (the same commands as docs/RUNBOOK.md 1.3).
tcli() { kubectl -n "$NS" exec temporal-0 -c temporal -- temporal "$@"; }

# Scenario outcome lines. Each scenario prints one PASS or FAIL line, then exits 0 or 1.
# INCONCLUSIVE (exit 2) means the scenario could not set up the condition it checks.
pass()         { printf '\033[1;32m[PASS]\033[0m %s\n' "$*"; exit 0; }
fail()         { printf '\033[1;31m[FAIL]\033[0m %s\n' "$*" >&2; exit 1; }
inconclusive() { printf '\033[1;33m[INCONCLUSIVE]\033[0m %s\n' "$*" >&2; exit 2; }
evidence()     { printf '         %s\n' "$*"; }

# Which cluster this is, so the evidence says where it ran.
verify_preflight() {
  require_cmd kubectl jq
  local ctx
  ctx="$(kubectl config current-context 2>/dev/null || true)"
  [[ -n "$ctx" ]] || die "no kubectl context: run scripts/local/k3d-up.sh or scripts/gke/up.sh first"
  kubectl -n "$NS" get statefulset temporal deployment/worker deployment/litellm >/dev/null \
    || die "the platform isn't deployed in namespace $NS on '$ctx' (scripts/local/apply-k8s.sh or scripts/gke/apply-k8s.sh)"
  log "cluster: ${ctx}"
}

# A workflow ID for this scenario: verify-<scenario>-<time>.
verify_id() { printf '%s-%s-%s' "$VERIFY_PREFIX" "$1" "$(date -u +%m%d%H%M%S)"; }

# start_research <workflow-id> <question>: start a research-summarize run (requires approval).
start_research() {
  local input
  input="$(jq -nc --arg q "$2" '{question: $q}')"
  tcli workflow start --task-queue research-summarize --type researchAndSummarize --workflow-id "$1" --input "$input" >/dev/null
}

# research_stage <workflow-id>: the run's progress stage (planning, …, awaiting_review, done), empty if unknown.
research_stage() {
  tcli workflow query --workflow-id "$1" --name progress -o json 2>/dev/null | jq -r '.queryResult[0].stage // empty' 2>/dev/null || true
}

# wait_for_stage <workflow-id> <stage> <seconds>: 0 once the run reaches the stage, 1 on timeout.
wait_for_stage() {
  local deadline=$((SECONDS + $3)) stage
  while ((SECONDS < deadline)); do
    stage="$(research_stage "$1")"
    [[ "$stage" == "$2" ]] && return 0
    [[ "$(workflow_status "$1")" =~ RUNNING ]] || return 1
    sleep 2
  done
  return 1
}

# workflow_status <workflow-id>: RUNNING, COMPLETED, FAILED, … (as the CLI prints it).
workflow_status() {
  tcli workflow describe --workflow-id "$1" -o json 2>/dev/null \
    | jq -r '.workflowExecutionInfo.status // empty' | tr '[:lower:]' '[:upper:]' | sed 's/^WORKFLOW_EXECUTION_STATUS_//'
}

# wait_until_closed <workflow-id> <seconds>: 0 once the run is no longer running.
wait_until_closed() {
  local deadline=$((SECONDS + $2))
  while ((SECONDS < deadline)); do
    [[ "$(workflow_status "$1")" =~ ^(RUNNING|)$ ]] || return 0
    sleep 2
  done
  return 1
}

# workflow_result_json <workflow-id>: the completed run's result.
workflow_result_json() { tcli workflow result --workflow-id "$1" -o json 2>/dev/null | jq -c '.result // empty'; }

# workflow_history <workflow-id>: the run's event history as JSON.
workflow_history() { tcli workflow show --workflow-id "$1" -o json; }

# approve_research <workflow-id>: approve the current draft (the "review" update).
approve_research() {
  tcli workflow update execute --workflow-id "$1" --name review --input '{"approved":true,"reviewer":"verify-script"}' >/dev/null
}

# Clean up a run a scenario started and no longer needs (never touches runs it didn't start).
terminate_quietly() {
  [[ "$1" == "${VERIFY_PREFIX}-"* ]] || return 0
  tcli workflow terminate --workflow-id "$1" --reason "verification scenario cleanup" >/dev/null 2>&1 || true
}

# litellm_admin <python>: run Python in the LiteLLM pod with call(path, body) bound to the gateway as
# the master key, which never leaves the pod. Extra input arrives as JSON on stdin (read with load_input()).
litellm_admin() {
  kubectl -n "$NS" exec -i deploy/litellm -c litellm -- python -c "
import json, os, sys, urllib.request, urllib.error
def call(path, body=None, key=None):
    headers = {'Authorization': 'Bearer ' + (key or os.environ['LITELLM_MASTER_KEY']), 'Content-Type': 'application/json'}
    req = urllib.request.Request('http://localhost:4000' + path, headers=headers,
                                 data=None if body is None else json.dumps(body).encode())
    with urllib.request.urlopen(req, timeout=120) as r:
        return json.load(r)
def load_input():
    return json.load(sys.stdin)
$1"
}

# agent_key <agent>: the agent's LiteLLM key from Secret litellm-agent-keys. Never print it.
agent_key() {
  local env
  env="LITELLM_KEY_$(tr '[:lower:]-' '[:upper:]_' <<<"$1")"
  kubectl -n "$NS" get secret litellm-agent-keys -o json | jq -r --arg k "$env" '.data[$k] // empty | @base64d'
}
