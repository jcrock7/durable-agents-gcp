#!/usr/bin/env bash
# Shared GitHub lookup and git fetch helpers for main-branch CI scripts.

require_gh_env() {
  if [[ -z "${GH_TOKEN:-}" ]]; then
    echo "Error: GH_TOKEN is required" >&2
    return 1
  fi
  if [[ -z "${GITHUB_REPOSITORY:-}" ]]; then
    echo "Error: GITHUB_REPOSITORY is required" >&2
    return 1
  fi
}

append_summary() {
  local line="$1"
  if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
    printf '%s\n' "$line" >> "$GITHUB_STEP_SUMMARY"
  fi
}

git_fetch_gh() {
  git -c credential.helper= -c 'credential.helper=!gh auth git-credential' fetch "$@"
}

prs_for_commit() {
  local sha="$1"
  local raw
  if ! raw="$(gh api "repos/${GITHUB_REPOSITORY}/commits/${sha}/pulls")"; then
    return 1
  fi
  jq -c '[.[] | select(.base.ref == "main")]' <<<"$raw"
}

fetch_pr_head() {
  local pr_num="$1"
  git_fetch_gh origin "refs/pull/${pr_num}/head:refs/ci/pr/${pr_num}" >/dev/null
}
