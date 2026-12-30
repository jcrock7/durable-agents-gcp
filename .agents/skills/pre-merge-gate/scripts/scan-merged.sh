#!/usr/bin/env bash
set -euo pipefail

if [[ $# -lt 2 ]]; then
  echo "Usage: bash scan-merged.sh <base|none> <sha>" >&2
  exit 2
fi

BASE_SHA="$1"
TARGET_SHA="$2"

_self_path="${BASH_SOURCE[0]}"
if [[ "$_self_path" == */* ]]; then
  SCRIPT_DIR="$(cd "${_self_path%/*}" && pwd)"
else
  SCRIPT_DIR="$(pwd)"
fi

# shellcheck source=ci-lib.sh
source "$SCRIPT_DIR/ci-lib.sh"
require_gh_env

gl_bin="$(bash "$SCRIPT_DIR/ensure-gitleaks.sh")"

run_gl_scan() {
  local log_opts="$1"
  local label="$2"
  if ! "$gl_bin" git --no-banner --redact --log-opts="$log_opts"; then
    echo "Secret scan failed (${label}). Rotate any exposed secret, then add its fingerprint to .gitleaksignore." >&2
    append_summary "Secret scan: FAILED (${label}) — rotate exposed secret"
    exit 1
  fi
}

seen_prs=" "
scan_commit_prs() {
  local commit_sha="$1"
  local pr_range_prefix="$2"
  local prs pr_num
  prs="$(prs_for_commit "$commit_sha")"
  while IFS= read -r pr_num; do
    [[ -z "$pr_num" ]] && continue
    case "$seen_prs" in
      *" ${pr_num} "*) continue ;;
    esac
    seen_prs="${seen_prs}${pr_num} "
    fetch_pr_head "$pr_num"
    local pr_head
    pr_head="$(git rev-parse "refs/ci/pr/${pr_num}")"
    if [[ -n "$pr_range_prefix" ]]; then
      run_gl_scan "${pr_range_prefix}..${pr_head}" "PR #${pr_num}"
    else
      run_gl_scan "$pr_head" "PR #${pr_num}"
    fi
  done < <(jq -r '.[].number' <<<"$prs")
}

if [[ "$BASE_SHA" == "none" ]]; then
  run_gl_scan "$TARGET_SHA" "full history of ${TARGET_SHA:0:12}"
  if git rev-parse --verify --quiet "${TARGET_SHA}^" >/dev/null 2>&1; then
    scan_commit_prs "$TARGET_SHA" "${TARGET_SHA}^"
  else
    scan_commit_prs "$TARGET_SHA" ""
  fi
else
  run_gl_scan "${BASE_SHA}..${TARGET_SHA}" "${BASE_SHA:0:12}..${TARGET_SHA:0:12}"
  while IFS= read -r c; do
    [[ -z "$c" ]] && continue
    scan_commit_prs "$c" "$BASE_SHA"
  done < <(git rev-list "${BASE_SHA}..${TARGET_SHA}")
fi

append_summary "Secret scan: clean (\`${BASE_SHA}\`..\`${TARGET_SHA:0:12}\`)"
