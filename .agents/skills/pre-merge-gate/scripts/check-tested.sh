#!/usr/bin/env bash
set -euo pipefail

if [[ $# -lt 1 ]]; then
  echo "Usage: bash check-tested.sh <sha>" >&2
  exit 2
fi

TARGET_SHA="$1"

_self_path="${BASH_SOURCE[0]}"
if [[ "$_self_path" == */* ]]; then
  SCRIPT_DIR="$(cd "${_self_path%/*}" && pwd)"
else
  SCRIPT_DIR="$(pwd)"
fi

# shellcheck source=ci-lib.sh
source "$SCRIPT_DIR/ci-lib.sh"
require_gh_env

git_fetch_gh origin main >/dev/null
origin_main_sha="$(git rev-parse origin/main)"
if [[ "$origin_main_sha" != "$TARGET_SHA" ]]; then
  echo "main has moved on; the newer run covers this commit" >&2
  append_summary "Tested check: stopped (main moved on)"
  exit 1
fi

if [[ "${DEPLOY_ANYWAY:-}" == "true" && "${GITHUB_EVENT_NAME:-}" == "workflow_dispatch" ]]; then
  actor="${GITHUB_ACTOR:-unknown}"
  echo "Tested check skipped via deploy_anyway by ${actor}"
  append_summary "Tested check: skipped via deploy_anyway by \`${actor}\`"
  exit 0
fi

retry_delay="${CI_RETRY_DELAY:-3}"
matched_pr="[]"
attempt=1
while [[ "$attempt" -le 5 ]]; do
  prs="$(prs_for_commit "$TARGET_SHA")"
  matched_pr="$(jq -c --arg sha "$TARGET_SHA" '[.[] | select(.merge_commit_sha == $sha)]' <<<"$prs")"
  if [[ "$(jq 'length' <<<"$matched_pr")" -gt 0 ]]; then
    break
  fi
  if [[ "$attempt" -lt 5 && "$retry_delay" != "0" ]]; then
    sleep "$retry_delay"
  fi
  attempt=$((attempt + 1))
done

if [[ "$(jq 'length' <<<"$matched_pr")" -eq 0 ]]; then
  echo "Tested check failed: direct push or no merged PR found for ${TARGET_SHA:0:12}. Fix: merge the next gated PR, or run the gate's checks on main locally and use \"deploy anyway\"." >&2
  append_summary "Tested check: FAILED (no merged PR for \`${TARGET_SHA:0:12}\`)"
  exit 1
fi

pr_num="$(jq -r '.[0].number' <<<"$matched_pr")"
fetch_pr_head "$pr_num"

main_tree="$(git rev-parse "${TARGET_SHA}^{tree}")"
pr_tree="$(git rev-parse "refs/ci/pr/${pr_num}^{tree}")"
if [[ "$main_tree" != "$pr_tree" ]]; then
  echo "Tested check failed: trees differ (main moved before the merge of PR #${pr_num}). Fix: merge the next gated PR, or run the gate's checks on main locally and use \"deploy anyway\"." >&2
  append_summary "Tested check: FAILED (trees differ for PR #${pr_num})"
  exit 1
fi

pr_head_12="$(git rev-parse --short=12 "refs/ci/pr/${pr_num}")"
tested_ok=0
tested_re='^TESTED: origin/main@[0-9a-f]{12} HEAD@([0-9a-f]{12})$'
while IFS= read -r line; do
  if [[ "$line" =~ $tested_re ]]; then
    if [[ "${BASH_REMATCH[1]}" == "$pr_head_12" ]]; then
      tested_ok=1
      break
    fi
  fi
done < <(jq -r '.[0].body // ""' <<<"$matched_pr" | tr -d '\r')

if [[ "$tested_ok" -ne 1 ]]; then
  echo "Tested check failed: missing or old TESTED: line for PR #${pr_num} (expected origin/main and HEAD@${pr_head_12}). Fix: run the gate, without --base, on the PR's final commit, paste the verdict into the PR, and re-run the workflow." >&2
  append_summary "Tested check: FAILED (missing or old TESTED: line on PR #${pr_num})"
  exit 1
fi

append_summary "Tested check: passed (PR #${pr_num}, \`HEAD@${pr_head_12}\`)"
