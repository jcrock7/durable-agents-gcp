#!/usr/bin/env bash
# Run the research agent's evals (promptfoo, ADR-0009) against the agent deployed on k3d:
# port-forward Temporal, run every labelled question end to end (tuned and held-out sets), and
# write agents/general/research-summarize/evals/RESULTS.md. Nothing is approved: revision cases
# are stopped at their second review. The agent writes nowhere, so there is nothing to reset.
#
# Costs money with real models (cents per run on Flash-Lite), billed to the agent's own LiteLLM
# key and budget. With LOCAL_MODELS=mock it is free and measures only the plumbing: the mock
# answers carry no facts or citations, so those checks fail.
#
# Usage: scripts/local/research-evals.sh [models label]
#   EVAL_SET=tuned|heldout|all   which set (default all)
#   EVAL_CASES=apollo-11,crispr  only these cases
#   EVAL_LIMIT=5                 only the first 5 cases
#   EVAL_RESULTS_JSON=/path/to/research.json  also copy the promptfoo results file here
source "$(dirname "${BASH_SOURCE[0]}")/../lib/common.sh"
source "$(dirname "${BASH_SOURCE[0]}")/../lib/k8s.sh"

refuse_root
require_cmd kubectl node pnpm

PROMPTFOO_VERSION=0.125.1
AGENT="${REPO_ROOT}/agents/general/research-summarize"
models="${1:-$(kubectl -n "$NS" get deploy litellm -o jsonpath='{.spec.template.spec.containers[0].envFrom[*].configMapRef.name}' | tr ' ' '\n' | grep litellm-env | xargs -I{} kubectl -n "$NS" get configmap {} -o jsonpath='{.data.LITELLM_FAST_MODEL} / {.data.LITELLM_SMART_MODEL}')}"

(cd "$REPO_ROOT" && pnpm install --frozen-lockfile >/dev/null)

kubectl -n "$NS" port-forward svc/temporal 7233:7233 >/dev/null 2>&1 &
pf=$!
trap 'kill $pf 2>/dev/null || true' EXIT
for _ in $(seq 1 30); do (exec 3<>/dev/tcp/127.0.0.1/7233) 2>/dev/null && break; sleep 0.5; done

log "running the research evals (models: ${models}, set: ${EVAL_SET:-all})"
out="$(mktemp -d)/results.json"
(cd "${AGENT}/evals" && \
  PROMPTFOO_DISABLE_TELEMETRY=1 PROMPTFOO_DISABLE_UPDATE=1 PROMPTFOO_DISABLE_SHARING=1 \
  EVAL_RUN="$(date -u +%m%d%H%M)" TEMPORAL_ADDRESS=localhost:7233 \
  npx -y "promptfoo@${PROMPTFOO_VERSION}" eval -c promptfooconfig.yaml -o "$out" --no-progress-bar) || true

if [[ -n "${EVAL_RESULTS_JSON:-}" && -f "$out" ]]; then
  mkdir -p "$(dirname "$EVAL_RESULTS_JSON")"
  cp "$out" "$EVAL_RESULTS_JSON"
fi

node "${AGENT}/evals/report.mjs" "$out" "${AGENT}/evals/RESULTS.md" "$models"
