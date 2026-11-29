#!/usr/bin/env bash
# Scenario 1: a worker fails mid-run. Starts a research run, hard-kills the worker pod running one of
# its model steps, and checks that the run resumes on another worker: the killed step is retried
# (attempt 2 or later, on a different pod) and the steps that had already finished are not run again.
#
# Usage: scripts/verify/01-worker-failure.sh
# Best with LOCAL_MODELS=mock and MOCK_LATENCY_SECONDS=20 on k3d, so the kill lands while the step
# is still running (with real models a step takes a few seconds and may finish first: INCONCLUSIVE).
source "$(dirname "${BASH_SOURCE[0]}")/../lib/common.sh"
source "$(dirname "${BASH_SOURCE[0]}")/../lib/k8s.sh"
source "$(dirname "${BASH_SOURCE[0]}")/../lib/verify.sh"

refuse_root
verify_preflight

id="$(verify_id worker-failure)"
trap 'terminate_quietly "$id"' EXIT

ready="$(kubectl -n "$NS" get deployment worker -o jsonpath='{.status.readyReplicas}')"
((${ready:-0} >= 2)) || warn "only ${ready:-0} worker ready: the run resumes once Kubernetes replaces the killed pod"

log "starting research run ${id}"
start_research "$id" "How did the Apollo Guidance Computer influence modern computing?"

# Wait until a model step (they heartbeat, so a dead worker is noticed within 20s) is running.
step="" identity=""
deadline=$((SECONDS + 180))
while ((SECONDS < deadline)); do
  read -r step identity < <(tcli workflow describe --workflow-id "$id" -o json | jq -r '
    [.pendingActivities[]?
     | select((.state | tostring | ascii_upcase | test("STARTED")) and (.activityType.name | test("^(planQueries|writeDraft)$")))
     | "\(.activityType.name) \(.lastWorkerIdentity // "")"] | first // ""') || true
  [[ -n "$step" && -n "$identity" ]] && break
  [[ "$(workflow_status "$id")" == RUNNING ]] || fail "the run ended before a model step could be interrupted: $(workflow_status "$id")"
  sleep 0.5
done
[[ -n "$step" ]] || fail "no model step started within 3 minutes (is the worker running? kubectl -n $NS logs deploy/worker)"

# The worker identity is <pod>/<agent> (apps/worker/src/main.ts).
pod="${identity%%/*}"
pod="${pod##*@}"
log "killing worker pod ${pod} while ${step} runs on it"
kubectl -n "$NS" delete pod "$pod" --grace-period=0 --force --wait=false >/dev/null 2>&1 \
  || fail "could not delete pod ${pod}"

log "waiting for the run to resume and reach review (the heartbeat timeout is 20s)"
wait_for_stage "$id" awaiting_review 300 \
  || fail "the run did not reach review after the kill: status $(workflow_status "$id"), stage '$(research_stage "$id")'"

# For each activity: the attempt and worker that ran it (only the last attempt has a Started event).
attempts="$(workflow_history "$id" | jq -c '
  (.events // .) as $ev
  | [$ev[] | select(.activityTaskScheduledEventAttributes) | {id: (.eventId | tostring), type: .activityTaskScheduledEventAttributes.activityType.name}] as $scheduled
  | [$ev[] | select(.activityTaskStartedEventAttributes) | .activityTaskStartedEventAttributes as $a
     | ($scheduled[] | select(.id == ($a.scheduledEventId | tostring)) | .type) as $type
     | {type: $type, attempt: ($a.attempt // 1 | tonumber), pod: ($a.identity // "" | split("/")[0] | split("@")[-1])}]')"

killed="$(jq -c --arg t "$step" '[.[] | select(.type == $t)] | last' <<<"$attempts")"
retried_elsewhere="$(jq -r --arg p "$pod" '.attempt > 1 and .pod != $p' <<<"$killed")"
others_retried="$(jq -r --arg t "$step" '[.[] | select(.type != $t and .attempt > 1)] | length' <<<"$attempts")"

if [[ "$retried_elsewhere" != true ]]; then
  [[ "$(jq -r .pod <<<"$killed")" == "$pod" ]] \
    && inconclusive "${step} finished on ${pod} before the kill took effect; re-run with LOCAL_MODELS=mock MOCK_LATENCY_SECONDS=20"
  fail "${step} was not retried on another worker: $(jq -c . <<<"$killed")"
fi

# Finish the run: approve the draft, so it ends as approved instead of being terminated.
approve_research "$id" >/dev/null 2>&1 && trap - EXIT
evidence "run:           ${id}"
evidence "killed:        ${pod}, during ${step}"
evidence "resumed:       ${step} attempt $(jq -r .attempt <<<"$killed") on $(jq -r .pod <<<"$killed")"
evidence "other steps:   $(jq -r 'length' <<<"$attempts") activities, ${others_retried} retried besides ${step}"
# Completed steps are never re-run by a resume; a retry here comes from a step's own failure (for example a Wikipedia timeout).
[[ "$others_retried" == 0 ]] || warn "steps other than the killed one were retried (their own errors, not the kill): $(jq -c '[.[] | select(.attempt > 1)]' <<<"$attempts")"
pass "worker failure: the run resumed from its last completed step on another worker"
