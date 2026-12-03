#!/usr/bin/env bash
# Reload the synthetic FOCUS bill behind the FinOps Cost Sentinel's MCP servers: drop schema finops
# and load it again from the agent's seeded generator. Every answer and recommendation the agent
# recorded is lost, so demos and evals start from the same state each time.
# apply-k8s.sh loads it once on its own; run this to reset.
#
# Usage: scripts/local/finops-load.sh
source "$(dirname "${BASH_SOURCE[0]}")/../lib/common.sh"
source "$(dirname "${BASH_SOURCE[0]}")/../lib/k8s.sh"

refuse_root
require_cmd kubectl node pnpm

load_finops force
