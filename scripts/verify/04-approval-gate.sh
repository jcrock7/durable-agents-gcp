#!/usr/bin/env bash
# Scenario 4: an action needs approval. A research run drafts its answer, then pauses at the review
# gate (the same ReviewGate from agent-kit that holds every Invoice Exception Resolver write until a
# person approves it). Checks that, while paused, the run holds no worker and runs no activity,
# that the gate refuses an incomplete decision, and that an approval resumes the run to completion.
#
# Usage: scripts/verify/04-approval-gate.sh [seconds to stay paused, default 20]
source "$(dirname "${BASH_SOURCE[0]}")/../lib/common.sh"
source "$(dirname "${BASH_SOURCE[0]}")/../lib/k8s.sh"
source "$(dirname "${BASH_SOURCE[0]}")/../lib/verify.sh"

refuse_root
verify_preflight
hold="${1:-20}"

id="$(verify_id approval)"
trap 'terminate_quietly "$id"' EXIT

log "starting research run ${id}"
start_research "$id" "How did the Apollo Guidance Computer influence modern computing?"
wait_for_stage "$id" awaiting_review 300 \
  || fail "the run did not reach review: status $(workflow_status "$id"), stage '$(research_stage "$id")'"

log "paused at the review gate; checking it stays paused for ${hold}s with nothing running"
sleep "$hold"
describe="$(tcli workflow describe --workflow-id "$id" -o json)"
pending="$(jq -r '[.pendingActivities[]?] | length' <<<"$describe")"
stage="$(research_stage "$id")"
[[ "$(workflow_status "$id")" == RUNNING && "$stage" == awaiting_review ]] \
  || fail "the run left the gate without a decision: status $(workflow_status "$id"), stage '${stage}'"
[[ "$pending" == 0 ]] || fail "${pending} activities are pending while the run waits for approval"

# An incomplete decision (a rejection without feedback) is refused, and the run keeps waiting.
if tcli workflow update execute --workflow-id "$id" --name review --input '{"approved":false}' >/dev/null 2>&1; then
  fail "the gate accepted a rejection without feedback"
fi
[[ "$(research_stage "$id")" == awaiting_review ]] || fail "a refused decision moved the run on"

log "approving"
approve_research "$id" || fail "the approval was refused"
wait_until_closed "$id" 60 || fail "the run did not finish within a minute of the approval"
result="$(workflow_result_json "$id")"
[[ "$(jq -r '.status // empty' <<<"$result")" == approved ]] \
  || fail "the run ended as '$(jq -r '.status // empty' <<<"$result")', expected 'approved'"
trap - EXIT

evidence "run:       ${id}"
evidence "paused:    ${hold}s at awaiting_review, 0 pending activities"
evidence "refused:   a rejection without feedback"
evidence "approved:  run completed as 'approved' by $(jq -r '.reviewer // "?"' <<<"$result")"
pass "approval gate: the run paused before acting and resumed only on approval"
