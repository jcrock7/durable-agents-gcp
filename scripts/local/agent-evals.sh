#!/usr/bin/env bash
# Run an agent's evals (promptfoo) against the agent deployed on k3d: port-forward Temporal, run
# every labelled case end to end (tuned and held-out sets), and write <agent-dir>/evals/RESULTS.md.
# Nothing is approved: runs that reach a review gate are stopped there. Works for any agent whose
# evals/ folder follows templates/agent/evals (promptfooconfig.yaml, report.mjs).
#
# Costs money with real models (cents per run), billed to the agent's own LiteLLM key and budget.
# With LOCAL_MODELS=mock it is free and measures only the plumbing.
#
# Usage: scripts/local/agent-evals.sh <agent-dir> [tuned|heldout|all] [models label]
#   <agent-dir>   for example agents/general/research-summarize (relative to the repo root, or absolute)
#   EVAL_CASES=id,id   only these cases
#   EVAL_LIMIT=5       only the first 5 cases
source "$(dirname "${BASH_SOURCE[0]}")/../lib/common.sh"
source "$(dirname "${BASH_SOURCE[0]}")/../lib/k8s.sh"

PROMPTFOO_VERSION=0.125.1

[[ $# -ge 1 ]] || die "usage: scripts/local/agent-evals.sh <agent-dir> [tuned|heldout|all] [models label]"
case "$1" in /*) AGENT="$1" ;; *) AGENT="${REPO_ROOT}/$1" ;; esac
set_name="${2:-${EVAL_SET:-all}}"
[[ "$set_name" =~ ^(tuned|heldout|all)$ ]] || die "set must be tuned, heldout or all (got '${set_name}')"
[[ -f "${AGENT}/evals/promptfooconfig.yaml" ]] || die "no ${AGENT}/evals/promptfooconfig.yaml"

refuse_root
require_cmd kubectl node pnpm

models="${3:-$(kubectl -n "$NS" get deploy litellm -o jsonpath='{.spec.template.spec.containers[0].envFrom[*].configMapRef.name}' | tr ' ' '\n' | grep litellm-env | xargs -I{} kubectl -n "$NS" get configmap {} -o jsonpath='{.data.LITELLM_FAST_MODEL} / {.data.LITELLM_SMART_MODEL}')}"

(cd "$REPO_ROOT" && pnpm install --frozen-lockfile >/dev/null && pnpm build >/dev/null)

kubectl -n "$NS" port-forward svc/temporal 7233:7233 >/dev/null 2>&1 &
pf=$!
trap 'kill $pf 2>/dev/null || true' EXIT
for _ in $(seq 1 30); do (exec 3<>/dev/tcp/127.0.0.1/7233) 2>/dev/null && break; sleep 0.5; done

log "running the evals in ${AGENT#"${REPO_ROOT}/"} (models: ${models}, set: ${set_name})"
out="$(mktemp -d)/results.json"
(cd "${AGENT}/evals" && \
  PROMPTFOO_DISABLE_TELEMETRY=1 PROMPTFOO_DISABLE_UPDATE=1 PROMPTFOO_DISABLE_SHARING=1 \
  EVAL_SET="$set_name" EVAL_RUN="$(date -u +%m%d%H%M)" TEMPORAL_ADDRESS=localhost:7233 \
  npx -y "promptfoo@${PROMPTFOO_VERSION}" eval -c promptfooconfig.yaml -o "$out" --no-progress-bar) || true

node "${AGENT}/evals/report.mjs" "$out" "${AGENT}/evals/RESULTS.md" "$models"
