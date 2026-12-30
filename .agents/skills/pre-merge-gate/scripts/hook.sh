#!/usr/bin/env bash
set -euo pipefail

if [[ $# -lt 1 ]]; then
  echo "Usage: bash hook.sh <pre-commit|pre-push>" >&2
  exit 2
fi

HOOK_NAME="$1"
shift

_self_path="${BASH_SOURCE[0]}"
if [[ "$_self_path" == */* ]]; then
  SCRIPT_DIR="$(cd "${_self_path%/*}" && pwd)"
else
  SCRIPT_DIR="$(pwd)"
fi

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"

if [[ -f ".gate.conf" ]]; then
  # shellcheck disable=SC1091
  source ".gate.conf"
fi

ZERO_SHA="0000000000000000000000000000000000000000"

case "$HOOK_NAME" in
  pre-commit)
    gl_bin="$(bash "$SCRIPT_DIR/ensure-gitleaks.sh")"
    "$gl_bin" protect --staged --no-banner --redact
    if [[ -n "${GATE_FORMAT_CMD:-}" ]]; then
      bash -c "$GATE_FORMAT_CMD"
    fi
    ;;
  pre-push)
    gl_bin=""
    scanned=0
    while read -r _local_ref local_sha _remote_ref remote_sha; do
      [[ -z "${local_sha:-}" ]] && continue
      if [[ "$local_sha" == "$ZERO_SHA" ]]; then
        continue
      fi
      if [[ -z "$gl_bin" ]]; then
        gl_bin="$(bash "$SCRIPT_DIR/ensure-gitleaks.sh")"
      fi
      if [[ -n "${remote_sha:-}" && "$remote_sha" != "$ZERO_SHA" ]] \
        && git cat-file -e "${remote_sha}^{commit}" 2>/dev/null; then
        range="${remote_sha}..${local_sha}"
      elif git rev-parse --verify --quiet origin/main >/dev/null 2>&1; then
        range="origin/main..${local_sha}"
      else
        range="$local_sha"
      fi
      "$gl_bin" git --no-banner --redact --log-opts="$range"
      scanned=1
    done
    if [[ "$scanned" -eq 1 && -n "${GATE_FAST_CMD:-}" ]]; then
      bash -c "$GATE_FAST_CMD"
    fi
    ;;
  *)
    echo "Unknown hook: $HOOK_NAME" >&2
    exit 2
    ;;
esac
