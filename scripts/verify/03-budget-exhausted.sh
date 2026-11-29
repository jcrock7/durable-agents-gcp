#!/usr/bin/env bash
# Scenario 3: an agent's budget is exhausted. Lowers the research agent's LiteLLM budget to what it
# has already spent, starts a run, and checks that the gateway refuses the first model call and the
# run stops at once with a clear failure type (BudgetExceeded), without retrying the call.
# The budget is put back afterwards, even if the scenario fails.
#
# Usage: scripts/verify/03-budget-exhausted.sh
source "$(dirname "${BASH_SOURCE[0]}")/../lib/common.sh"
source "$(dirname "${BASH_SOURCE[0]}")/../lib/k8s.sh"
source "$(dirname "${BASH_SOURCE[0]}")/../lib/verify.sh"

refuse_root
verify_preflight

key="$(agent_key research-summarize)"
[[ -n "$key" ]] || die "no LiteLLM key for research-summarize in Secret litellm-agent-keys (run the apply script)"

# key_budget <max_budget|"">: set the key's budget, or with no value print {max_budget, spend}.
key_budget() {
  jq -nc --arg key "$key" --arg budget "${1:-}" '{key: $key, budget: $budget}' | litellm_admin '
inp = load_input()
if inp["budget"]:
    call("/key/update", {"key": inp["key"], "max_budget": float(inp["budget"])})
info = call("/key/info?key=" + inp["key"])["info"]
print(json.dumps({"max_budget": info.get("max_budget"), "spend": info.get("spend") or 0}))
'
}

before="$(key_budget)"
original="$(jq -r '.max_budget // empty' <<<"$before")"
spent="$(jq -r '.spend' <<<"$before")"
[[ -n "$original" ]] || die "the research agent's key has no budget to restore; refusing to change it"

id="$(verify_id budget)"
restore() {
  terminate_quietly "$id"
  key_budget "$original" >/dev/null && log "budget restored to ${original} USD" || warn "could not restore the budget: set max_budget=${original} on key agent-research-summarize"
}
trap restore EXIT

# LiteLLM refuses a call once spend >= max_budget.
log "lowering the research agent's budget from ${original} to ${spent} USD (already spent)"
key_budget "$spent" >/dev/null

log "starting research run ${id}"
start_research "$id" "How did the Apollo Guidance Computer influence modern computing?"
wait_until_closed "$id" 120 || fail "the run is still running after 2 minutes (stage '$(research_stage "$id")'); expected it to stop at the first model call"
status="$(workflow_status "$id")"
[[ "$status" == FAILED ]] || fail "the run ended as ${status}, expected FAILED with BudgetExceeded"

history="$(workflow_history "$id")"
grep -q '"BudgetExceeded"' <<<"$history" || fail "the run failed, but not with BudgetExceeded: $(jq -c '[(.events // .)[] | select(.workflowExecutionFailedEventAttributes)] | first' <<<"$history" | head -c 400)"
attempts="$(jq -r '[(.events // .)[] | .activityTaskStartedEventAttributes.attempt // empty | tonumber] | max // 0' <<<"$history")"
[[ "$attempts" == 1 ]] || fail "the refused call was retried (attempt ${attempts}); budget errors must not be retried"
message="$(jq -r '[(.events // .)[] | .workflowExecutionFailedEventAttributes.failure | .. | .message? // empty] | map(select(test("budget"; "i"))) | first // ""' <<<"$history")"

evidence "budget:    lowered to ${spent} USD (from ${original}) for the run, then restored"
evidence "run:       ${id} FAILED after 1 attempt: ${message}"
pass "budget exhausted: the gateway refused the call and the run stopped with BudgetExceeded"
