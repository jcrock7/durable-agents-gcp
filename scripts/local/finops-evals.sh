#!/usr/bin/env bash
# Run the FinOps Cost Sentinel evals (promptfoo, ADR-0009) against the agent deployed on k3d:
# load the eval set's bill, port-forward Temporal, run every labelled question end to end, write
# the Markdown report and (for a complete run on real models) a run record for the portal's Evals
# page, then put the demo bill back (answers and recommendations the run recorded are dropped).
#
# Two sets (agents/technology/finops-cost-sentinel/evals/sets.json):
#   tuned    seed 1117, the demo bill; the prompts and skills are developed against it  → evals/RESULTS.md
#   heldout  seed 2207, the same questions on another seed, never used for tuning      → evals/RESULTS-heldout.md
#
# Costs money with real models (estimated at about $0.04 a question), billed to the agent's own
# LiteLLM key and budget. With LOCAL_MODELS=mock it is free, measures only the plumbing, and is
# not recorded. Deploy the worker from this checkout first: the record names its prompt version.
#
# Usage: scripts/local/finops-evals.sh [models label]
#   EVAL_SET=heldout                       the held-out set (default tuned)
#   EVAL_SCENARIOS=credit,data_gap         only these scenarios  (partial: not recorded)
#   EVAL_LIMIT=5                           only the first 5      (partial: not recorded)
source "$(dirname "${BASH_SOURCE[0]}")/../lib/common.sh"
source "$(dirname "${BASH_SOURCE[0]}")/../lib/k8s.sh"

refuse_root
require_cmd kubectl node pnpm

PROMPTFOO_VERSION=0.125.1
AGENT="${REPO_ROOT}/agents/technology/finops-cost-sentinel"
EVAL_SET="${EVAL_SET:-tuned}"
seed="$(node -e 'const s=require(process.argv[1])[process.argv[2]]; if(!s) process.exit(1); console.log(s.seed)' "${AGENT}/evals/sets.json" "$EVAL_SET")" \
  || die "unknown eval set \"${EVAL_SET}\": see ${AGENT#"$REPO_ROOT"/}/evals/sets.json"
models="${1:-$(kubectl -n "$NS" get deploy litellm -o jsonpath='{.spec.template.spec.containers[0].envFrom[*].configMapRef.name}' | tr ' ' '\n' | grep litellm-env | xargs -I{} kubectl -n "$NS" get configmap {} -o jsonpath='{.data.LITELLM_FAST_MODEL} / {.data.LITELLM_SMART_MODEL}')}"

# Only a complete run on real models becomes a record (and RESULTS*.md); anything else is a check.
tmp="$(mktemp -d)"
report="${AGENT}/evals/RESULTS.md"
[[ "$EVAL_SET" == "tuned" ]] || report="${AGENT}/evals/RESULTS-${EVAL_SET}.md"
record_dir="${AGENT}/evals/runs"
if [[ -n "${EVAL_LIMIT:-}${EVAL_SCENARIOS:-}" || "$models" == *mock* ]]; then
  log "not recorded: partial or mock run (report in ${tmp})"
  report="${tmp}/RESULTS.md"
  record_dir=""
fi

(cd "$REPO_ROOT" && pnpm install --frozen-lockfile >/dev/null && pnpm exec tsc -b "$AGENT")

pf=""
restore() {
  [[ -n "$pf" ]] && kill "$pf" 2>/dev/null
  log "putting the demo bill back"
  FINOPS_SEED=1117 load_finops force
}
trap restore EXIT

# The set's bill, freshly loaded, so earlier answers and recommendations don't leak into the run.
[[ "$EVAL_SET" == "tuned" ]] || warn "the portal shows the ${EVAL_SET} set's bill (seed ${seed}) until this run ends"
FINOPS_SEED="$seed" load_finops force

kubectl -n "$NS" port-forward svc/temporal 7233:7233 >/dev/null 2>&1 &
pf=$!
for _ in $(seq 1 30); do (exec 3<>/dev/tcp/127.0.0.1/7233) 2>/dev/null && break; sleep 0.5; done

log "running the ${EVAL_SET} evals (seed ${seed}, models: ${models})"
out="${tmp}/results.json"
started="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
(cd "${AGENT}/evals" && \
  PROMPTFOO_DISABLE_TELEMETRY=1 PROMPTFOO_DISABLE_UPDATE=1 PROMPTFOO_DISABLE_SHARING=1 \
  EVAL_SET="$EVAL_SET" EVAL_RUN="$(date -u +%m%d%H%M)" TEMPORAL_ADDRESS=localhost:7233 \
  npx -y "promptfoo@${PROMPTFOO_VERSION}" eval -c promptfooconfig.yaml -o "$out" --no-progress-bar) || true

EVAL_SET="$EVAL_SET" EVAL_STARTED_AT="$started" EVAL_RECORD_DIR="$record_dir" \
  node "${AGENT}/evals/report.mjs" "$out" "$report" "$models"
