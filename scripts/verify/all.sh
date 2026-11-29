#!/usr/bin/env bash
# Run the verification scenarios in order and print a summary. Exits non-zero if any scenario failed.
# Usage: scripts/verify/all.sh [scenario number ...]     e.g. scripts/verify/all.sh 1 4
source "$(dirname "${BASH_SOURCE[0]}")/../lib/common.sh"

refuse_root
dir="$(dirname "${BASH_SOURCE[0]}")"
wanted=("$@")
results=()
failed=0
for script in "$dir"/0[1-9]-*.sh; do
  name="$(basename "$script" .sh)"
  if ((${#wanted[@]})); then
    printf '%s\n' "${wanted[@]}" | grep -qx "$((10#${name%%-*}))" || continue
  fi
  log "=== ${name} ==="
  set +e
  "$script"
  code=$?
  set -e
  case $code in
    0) results+=("PASS          ${name}") ;;
    2) results+=("INCONCLUSIVE  ${name}") ;;
    *) results+=("FAIL          ${name}"); failed=1 ;;
  esac
done

log "=== summary ==="
printf '  %s\n' "${results[@]}"
exit "$failed"
