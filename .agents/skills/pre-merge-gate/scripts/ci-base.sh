#!/usr/bin/env bash
set -euo pipefail

if [[ $# -lt 2 ]]; then
  echo "Usage: bash ci-base.sh <workflow-file> <sha>" >&2
  exit 2
fi

WORKFLOW_FILE="$1"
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

runs_json="$(gh api "repos/${GITHUB_REPOSITORY}/actions/workflows/${WORKFLOW_FILE}/runs?branch=main&status=success&per_page=30")"

base_sha="none"
while IFS= read -r candidate; do
  [[ -z "$candidate" ]] && continue
  if git merge-base --is-ancestor "$candidate" "$TARGET_SHA" 2>/dev/null; then
    base_sha="$candidate"
    break
  fi
done < <(jq -r '.workflow_runs[]? | select((.display_title // "") | (startswith("Main: changed") or startswith("Main: all"))) | .head_sha' <<<"$runs_json")

append_summary "CI base for \`${TARGET_SHA:0:12}\`: \`${base_sha}\`"
printf '%s\n' "$base_sha"
