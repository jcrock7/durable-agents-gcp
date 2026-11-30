#!/usr/bin/env bash
# Check the MCP servers in the cluster end to end through the agent's own allow-listed client:
# port-forward erp-read, erp-write, docs and match-engine, then run the agent's verify script (lists each
# server's tools, makes one read call per server, and checks that write tools stay hidden from
# the model). Changes no data.
#
# With "cve": the CVE Remediator's servers (osv, github, sandbox-runner) and its verify script instead, plus a
# warning when the osv server is still in fixture mode (OSV_FIXTURES_DIR) after an eval run.
#
# With "finops": the FinOps Cost Sentinel's servers (finops-read, finops-write) and its verify script.
#
# Usage: scripts/local/mcp-verify.sh [cve|finops]
source "$(dirname "${BASH_SOURCE[0]}")/../lib/common.sh"
source "$(dirname "${BASH_SOURCE[0]}")/../lib/k8s.sh"

refuse_root
require_cmd kubectl node pnpm

WHICH="${1:-invoice}"
case "$WHICH" in
  invoice) AGENT="${REPO_ROOT}/agents/general/invoice-exception-resolver" ;;
  cve)     AGENT="${REPO_ROOT}/agents/technology/cve-remediator" ;;
  finops)  AGENT="${REPO_ROOT}/agents/technology/finops-cost-sentinel" ;;
  *) die "usage: scripts/local/mcp-verify.sh [cve|finops]" ;;
esac
log "building the agent package"
(cd "$REPO_ROOT" && pnpm install --frozen-lockfile >/dev/null && pnpm exec tsc -b "$AGENT")

pids=()
cleanup() { for p in "${pids[@]}"; do kill "$p" 2>/dev/null || true; done; }
trap cleanup EXIT

forward() { # forward <service> <local-port>
  kubectl -n "$NS" port-forward "svc/$1" "$2:8080" >/dev/null 2>&1 &
  pids+=("$!")
}
if [[ "$WHICH" == cve ]]; then
  forward mcp-osv 18085
  forward mcp-github 18086
  forward mcp-sandbox-runner 18087
  ports=(18085 18086 18087)
elif [[ "$WHICH" == finops ]]; then
  forward mcp-finops-read 18088
  forward mcp-finops-write 18089
  ports=(18088 18089)
else
  forward mcp-erp-read 18081
  forward mcp-erp-write 18082
  forward mcp-docs 18083
  forward mcp-match-engine 18084
  ports=(18081 18082 18083 18084)
fi

for port in "${ports[@]}"; do
  for _ in $(seq 1 30); do
    (exec 3<>"/dev/tcp/127.0.0.1/${port}") 2>/dev/null && break
    sleep 0.5
  done
done

if [[ "$WHICH" == cve ]]; then
  # An eval run that was killed can leave the osv server on its recordings (scripts/local/cve-evals.sh).
  fixtures="$(kubectl -n "$NS" get deploy mcp-osv -o jsonpath='{.spec.template.spec.containers[0].env[?(@.name=="OSV_FIXTURES_DIR")].value}' 2>/dev/null || true)"
  if [[ -n "$fixtures" ]]; then
    warn "mcp-osv has OSV_FIXTURES_DIR=${fixtures}: it answers from recordings, not live OSV. Undo: kubectl -n $NS set env deploy/mcp-osv OSV_FIXTURES_DIR-"
  fi
  MCP_OSV_URL=http://localhost:18085/mcp \
  MCP_GITHUB_URL=http://localhost:18086/mcp \
  MCP_SANDBOX_RUNNER_URL=http://localhost:18087/mcp \
    node "${AGENT}/dist/verify-mcp.js"
elif [[ "$WHICH" == finops ]]; then
  MCP_FINOPS_READ_URL=http://localhost:18088/mcp \
  MCP_FINOPS_WRITE_URL=http://localhost:18089/mcp \
    node "${AGENT}/dist/verify-mcp.js"
else
  MCP_ERP_READ_URL=http://localhost:18081/mcp \
  MCP_ERP_WRITE_URL=http://localhost:18082/mcp \
  MCP_DOCS_URL=http://localhost:18083/mcp \
  MCP_MATCH_ENGINE_URL=http://localhost:18084/mcp \
    node "${AGENT}/dist/verify-mcp.js"
fi
