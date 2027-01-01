#!/usr/bin/env bash
# Run the Invoice Exception Resolver evals (promptfoo, ADR-0009) against the agent deployed on k3d:
# port-forward Temporal, run every labelled exception of one eval set end to end, write the
# Markdown report and (for a complete run on real models) a run record for the portal's Evals
# page, then reset the synthetic ERP (cases the rules let through post resolutions to it).
#
# Two sets (agents/general/invoice-exception-resolver/evals/sets.json):
#   tuned    seed 20931, the demo ERP; the prompts and policy were developed against it  → evals/RESULTS.md
#   heldout  seed 41207, never used for tuning                                           → evals/RESULTS-heldout.md
# A held-out run swaps the docs MCP server image and the ERP to the held-out seed for its duration
# (the portal shows held-out data meanwhile), then puts the demo image and ERP back, even on failure.
#
# Costs money with real models (about $0.005 per case on Flash-Lite), billed to the agent's own
# LiteLLM key and budget. With LOCAL_MODELS=mock it is free, measures only the plumbing, and is not recorded.
# Deploy the worker from this checkout first: the record names the checkout's prompt version.
#
# Usage: scripts/local/invoice-evals.sh [models label]
#   EVAL_SET=heldout                           the held-out set (default tuned)
#   EVAL_SCENARIOS=price_overcharge,wrong_po  only these scenarios  (partial: not recorded)
#   EVAL_PER_SCENARIO=2                        the first 2 of each   (partial: not recorded)
#   EVAL_LIMIT=10                              only the first 10     (partial: not recorded)
#   EVAL_RESULTS_JSON=/path/to/invoice.json    also copy the promptfoo results file here
source "$(dirname "${BASH_SOURCE[0]}")/../lib/common.sh"
source "$(dirname "${BASH_SOURCE[0]}")/../lib/k8s.sh"
source "$(dirname "${BASH_SOURCE[0]}")/../lib/images.sh"

refuse_root
require_cmd kubectl node pnpm

PROMPTFOO_VERSION=0.125.1
AGENT="${REPO_ROOT}/agents/general/invoice-exception-resolver"
EVAL_SET="${EVAL_SET:-tuned}"
seed="$(node -e 'const s=require(process.argv[1])[process.argv[2]]; if(!s) process.exit(1); console.log(s.seed)' "${AGENT}/evals/sets.json" "$EVAL_SET")" \
  || die "unknown eval set \"${EVAL_SET}\": see ${AGENT#"$REPO_ROOT"/}/evals/sets.json"
models="${1:-$(kubectl -n "$NS" get deploy litellm -o jsonpath='{.spec.template.spec.containers[0].envFrom[*].configMapRef.name}' | tr ' ' '\n' | grep litellm-env | xargs -I{} kubectl -n "$NS" get configmap {} -o jsonpath='{.data.LITELLM_FAST_MODEL} / {.data.LITELLM_SMART_MODEL}')}"

# Only a complete run on real models becomes a record (and RESULTS*.md); anything else is a check.
tmp="$(mktemp -d)"
report="${AGENT}/evals/RESULTS.md"
[[ "$EVAL_SET" == "tuned" ]] || report="${AGENT}/evals/RESULTS-${EVAL_SET}.md"
record_dir="${AGENT}/evals/runs"
if [[ -n "${EVAL_LIMIT:-}${EVAL_SCENARIOS:-}${EVAL_PER_SCENARIO:-}" || "$models" == *mock* ]]; then
  log "not recorded: partial or mock run (report in ${tmp})"
  report="${tmp}/RESULTS.md"
  record_dir=""
fi

(cd "$REPO_ROOT" && pnpm install --frozen-lockfile >/dev/null && pnpm exec tsc -b "$AGENT")

docs_image=""
pf=""
restore() {
  [[ -n "$pf" ]] && kill "$pf" 2>/dev/null
  if [[ -n "$docs_image" ]]; then
    log "putting the demo docs image and ERP back"
    set_docs_image "$docs_image"
  fi
  load_erp force
}

if [[ "$EVAL_SET" != "tuned" ]]; then
  require_cmd docker k3d jq
  load_env
  warn "the portal shows the ${EVAL_SET} set's data (seed ${seed}) until this run ends"
  REG_PORT="${K3D_REGISTRY_PORT:-5000}"
  heldout_ref="mcp-docs:$(image_tag)-seed${seed}"
  build_image mcp-docs "localhost:${REG_PORT}/${heldout_ref}" --build-arg "ERP_SEED=${seed}"
  docker push -q "localhost:${REG_PORT}/${heldout_ref}" >/dev/null
fi

# Whatever the set, the demo docs image must be the one deployed now: a held-out (-seed) image left
# by an interrupted run would make a tuned run measure the wrong seed, and a held-out run "restore" to it.
docs_now="$(kubectl -n "$NS" get deploy mcp-docs -o jsonpath='{.spec.template.spec.containers[?(@.name=="docs")].image}')"
[[ -n "$docs_now" ]] || die "mcp-docs is not deployed: run scripts/local/apply-k8s.sh"
[[ "$docs_now" != *-seed* ]] || die "a held-out docs image is still deployed (${docs_now}): run scripts/local/apply-k8s.sh to put the demo one back"

if [[ "$EVAL_SET" != "tuned" ]]; then
  # Remember what is deployed now, and set the trap before changing anything, so a failed run restores it.
  docs_image="$docs_now"
  trap restore EXIT
  set_docs_image "$(k3d_registry_name):${REG_PORT}/${heldout_ref}"
  load_erp force
else
  trap restore EXIT
fi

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

if [[ -n "${EVAL_RESULTS_JSON:-}" && -f "$out" ]]; then
  mkdir -p "$(dirname "$EVAL_RESULTS_JSON")"
  cp "$out" "$EVAL_RESULTS_JSON"
fi

EVAL_SET="$EVAL_SET" EVAL_STARTED_AT="$started" EVAL_RECORD_DIR="$record_dir" \
  node "${AGENT}/evals/report.mjs" "$out" "$report" "$models"
