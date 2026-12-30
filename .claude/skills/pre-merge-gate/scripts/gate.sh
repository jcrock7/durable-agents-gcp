#!/usr/bin/env bash
set -euo pipefail

BASE_ARG=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --base)
      if [[ $# -lt 2 ]]; then
        echo "Error: --base requires a git ref" >&2
        exit 2
      fi
      BASE_ARG="$2"
      shift 2
      ;;
    -h|--help)
      echo "Usage: bash skills/pre-merge-gate/scripts/gate.sh [--base <ref>]"
      exit 0
      ;;
    *)
      echo "Unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

if ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  echo "Error: must run inside a git repository" >&2
  exit 2
fi

_self_path="${BASH_SOURCE[0]}"
if [[ "$_self_path" == */* ]]; then
  SCRIPT_DIR="$(cd "${_self_path%/*}" && pwd)"
else
  SCRIPT_DIR="$(pwd)"
fi
REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"

EMPTY_TREE="4b825dc642cb6eb9a060e54bf8d69288fbee4904"
LOG_DIR="$(mktemp -d)"

CHECK_LINES=()
FAILED_LOGS=()
HIGH_RISK_SKIPS=()
FAILURES=0
LANG_CHECKS_RAN=0
HAS_NON_DOC_CODE=0
REQUIRED_SKIP_NAME=""
BEHIND_TARGET=0

record_check() {
  local name="$1" status="$2"
  CHECK_LINES+=("  ${name}: ${status}")
  case "$status" in
    SKIP*|WARN*)
      case "$name" in
        semgrep|shellcheck|comments|fetch|conflicts) ;;
        *)
          if [[ -z "$REQUIRED_SKIP_NAME" ]]; then
            REQUIRED_SKIP_NAME="$name"
          fi
          ;;
      esac
      ;;
  esac
}

run_check() {
  local name="$1" cmd="$2"
  local safe_name
  safe_name="$(printf '%s' "$name" | tr '/ :*' '____')"
  local log_file="$LOG_DIR/${safe_name}.log"
  if bash -c "$cmd" >"$log_file" 2>&1; then
    record_check "$name" "PASS"
    return 0
  else
    record_check "$name" "FAIL"
    FAILED_LOGS+=("${name}|${log_file}")
    FAILURES=$((FAILURES + 1))
    return 1
  fi
}

resolve_base() {
  if [[ -n "$BASE_ARG" ]]; then
    if git rev-parse --verify --quiet "$BASE_ARG" >/dev/null; then
      printf '%s' "$BASE_ARG"
      return 0
    fi
    echo "Error: invalid --base ref '$BASE_ARG'" >&2
    exit 2
  fi

  local cur_branch=""
  cur_branch="$(git symbolic-ref --quiet --short HEAD 2>/dev/null || true)"

  local candidate
  for candidate in origin/main main origin/master master; do
    if [[ "$candidate" == "$cur_branch" ]]; then
      continue
    fi
    if git rev-parse --verify --quiet "$candidate" >/dev/null; then
      printf '%s' "$candidate"
      return 0
    fi
  done

  if git rev-parse --verify --quiet HEAD~1 >/dev/null; then
    printf '%s' "HEAD~1"
    return 0
  fi

  printf '%s' "$EMPTY_TREE"
}

BASE_REF="$(resolve_base)"
if [[ "$BASE_REF" == origin/* ]]; then
  fetch_log="$LOG_DIR/fetch.log"
  if ! GIT_TERMINAL_PROMPT=0 git fetch origin "${BASE_REF#origin/}" >"$fetch_log" 2>&1; then
    record_check "fetch" "WARN (could not fetch ${BASE_REF})"
  fi
fi

MERGE_BASE="$BASE_REF"
if [[ "$BASE_REF" != "$EMPTY_TREE" ]]; then
  MERGE_BASE="$(git merge-base "$BASE_REF" HEAD 2>/dev/null || printf '%s' "$BASE_REF")"
fi

START_HEAD=""
if git rev-parse --verify --quiet HEAD >/dev/null 2>&1; then
  START_HEAD="$(git rev-parse HEAD)"
fi
DIRTY_BEFORE=0
if [[ -n "$(git status --porcelain 2>/dev/null || true)" ]]; then
  DIRTY_BEFORE=1
fi

array_contains() {
  local needle="$1"
  shift
  local item
  for item in "$@"; do
    [[ "$item" == "$needle" ]] && return 0
  done
  return 1
}

# Collect deduplicated changed files (committed since base + staged + unstaged + untracked)
CHANGED_FILES=()

add_file() {
  local f="$1"
  [[ -z "$f" ]] && return 0
  if [[ ${#CHANGED_FILES[@]} -eq 0 ]] || ! array_contains "$f" "${CHANGED_FILES[@]}"; then
    CHANGED_FILES+=("$f")
  fi
}

HAS_HEAD=0
if git rev-parse --verify --quiet HEAD >/dev/null 2>&1; then
  HAS_HEAD=1
fi

if [[ "$BASE_REF" == "$EMPTY_TREE" ]]; then
  if [[ "$HAS_HEAD" -eq 1 ]]; then
    while IFS= read -r -d '' f; do add_file "$f"; done < <(git diff --name-only -z "$EMPTY_TREE" HEAD 2>/dev/null || true)
  fi
  while IFS= read -r -d '' f; do add_file "$f"; done < <(git diff --cached --name-only -z 2>/dev/null || true)
  while IFS= read -r -d '' f; do add_file "$f"; done < <(git diff --name-only -z 2>/dev/null || true)
  while IFS= read -r -d '' f; do add_file "$f"; done < <(git ls-files --others --exclude-standard -z 2>/dev/null || true)
else
  while IFS= read -r -d '' f; do add_file "$f"; done < <(git diff --name-only -z "${MERGE_BASE}..HEAD" 2>/dev/null || true)
  while IFS= read -r -d '' f; do add_file "$f"; done < <(git diff --cached --name-only -z 2>/dev/null || true)
  while IFS= read -r -d '' f; do add_file "$f"; done < <(git diff --name-only -z 2>/dev/null || true)
  while IFS= read -r -d '' f; do add_file "$f"; done < <(git ls-files --others --exclude-standard -z 2>/dev/null || true)
fi

DIFF_STAT=""
if [[ "$BASE_REF" == "$EMPTY_TREE" ]]; then
  if [[ "$HAS_HEAD" -eq 1 ]]; then
    DIFF_STAT="$(git diff --shortstat "$EMPTY_TREE" 2>/dev/null | sed 's/^ *//' || true)"
  else
    DIFF_STAT="$(git diff --cached --shortstat 2>/dev/null | sed 's/^ *//' || true)"
  fi
else
  DIFF_STAT="$(git diff --shortstat "${MERGE_BASE}" 2>/dev/null | sed 's/^ *//' || true)"
fi
[[ -z "$DIFF_STAT" ]] && DIFF_STAT="0 files changed"

# Classify risk
RISK="LOW"
EVALS_CHANGED="no"
RISK_PATHS=()
TF_CHANGED=0
SH_CHANGED=()

is_doc_only_path() {
  local p="$1"
  case "$p" in
    *.md|docs/*|LICENSE|LICENSE.*|.gitignore) return 0 ;;
    .agents/skills/*.png|.agents/skills/*.svg|.agents/skills/*.jpg|.agents/skills/*.jpeg|.agents/skills/*.webp|.agents/skills/*.gif) return 0 ;;
    .claude/skills/*.png|.claude/skills/*.svg|.claude/skills/*.jpg|.claude/skills/*.jpeg|.claude/skills/*.webp|.claude/skills/*.gif) return 0 ;;
    *) return 1 ;;
  esac
}

is_high_risk_path() {
  local p="$1"
  local lower
  lower="$(printf '%s' "$p" | tr '[:upper:]' '[:lower:]')"
  case "$lower" in
    claude.md|*/claude.md|agents.md|*/agents.md|factory.yml|.gate.conf|.github/workflows/*)
      return 0 ;;
    .agents/skills/*|.claude/skills/*)
      case "$lower" in
        *.md|*.png|*.svg|*.jpg|*.jpeg|*.webp|*.gif) return 1 ;;
      esac
      ;;
  esac
  case "$lower" in
    sessions.md|*/theme/tokens.*|*/ui/tokens.*) return 1 ;;
  esac
  case "$lower" in
    *auth*|*token*|*secret*|*jwt*|*session*|.env|*.env|.env.*|*/.env.*|.dev.vars|.dev.vars.*|*/.dev.vars*)
      return 0 ;;
    *.tf|platform/*|*k8s*|*kustomiz*|wrangler.*|*/wrangler.*|eas.json|*/eas.json|cloudflared/*|.github/workflows/*|dockerfile*|*/dockerfile*|docker-compose*|*/docker-compose*)
      return 0 ;;
    claude.md|*/claude.md|agents.md|*/agents.md|factory.yml|.gate.conf)
      return 0 ;;
    *migration*|*alembic*|*drizzle*|*.sql|schema.*|packages/schema/*|*db/*schema*|*guardrail*|*prompt*|evals/*|*/evals/*|*vllm*)
      return 0 ;;
    *)
      return 1 ;;
  esac
}

if [[ ${#CHANGED_FILES[@]} -gt 0 ]]; then
  for f in "${CHANGED_FILES[@]}"; do
    lower_f="$(printf '%s' "$f" | tr '[:upper:]' '[:lower:]')"
    case "$lower_f" in
      evals/*|*/evals/*|*prompt*) EVALS_CHANGED="yes" ;;
    esac
    case "$f" in
      *.tf) TF_CHANGED=1 ;;
      *.sh) [[ -f "$f" ]] && SH_CHANGED+=("$f") ;;
    esac
    if ! is_doc_only_path "$f"; then
      HAS_NON_DOC_CODE=1
      if [[ "$RISK" == "LOW" ]]; then
        RISK="STANDARD"
      fi
    fi
    if is_high_risk_path "$f"; then
      RISK="HIGH"
      RISK_PATHS+=("$f")
    fi
  done
fi

join_comma() {
  if [[ $# -eq 0 ]]; then
    printf 'none'
    return 0
  fi
  printf '%s\n' "$@" | paste -sd, -
}

emit_report() {
  local tested_line=""
  local cur_head=""
  cur_head="$(git rev-parse HEAD 2>/dev/null || true)"
  if [[ "$BEHIND_TARGET" -eq 1 ]]; then
    tested_line="TESTED: none (behind ${BASE_REF})"
  elif [[ "$FAILURES" -gt 0 ]]; then
    tested_line="TESTED: none (checks failed)"
  elif [[ "$BASE_REF" == "$EMPTY_TREE" || "$BASE_REF" == "HEAD~1" || "$HAS_HEAD" -eq 0 ]]; then
    tested_line="TESTED: none (no target branch)"
  elif [[ -n "$REQUIRED_SKIP_NAME" ]]; then
    tested_line="TESTED: none (${REQUIRED_SKIP_NAME} did not run)"
  elif [[ "$DIRTY_BEFORE" -eq 1 || -n "$(git status --porcelain 2>/dev/null || true)" ]]; then
    tested_line="TESTED: none (uncommitted changes)"
  elif [[ "$cur_head" != "$START_HEAD" ]]; then
    tested_line="TESTED: none (HEAD changed during the run)"
  else
    local target_sha12 head_sha12
    target_sha12="$(git rev-parse --short=12 "$BASE_REF")"
    head_sha12="$(git rev-parse --short=12 HEAD)"
    tested_line="TESTED: ${BASE_REF}@${target_sha12} HEAD@${head_sha12}"
  fi

  printf 'BASE: %s\n' "$BASE_REF"
  printf 'RISK: %s\n' "$RISK"
  printf 'FILES_CHANGED: %d\n' "${#CHANGED_FILES[@]}"
  printf 'DIFF_STAT: %s\n' "$DIFF_STAT"
  if [[ ${#RISK_PATHS[@]} -gt 0 ]]; then
    printf 'RISK_PATHS: %s\n' "$(join_comma "${RISK_PATHS[@]}")"
  else
    printf 'RISK_PATHS: none\n'
  fi
  printf 'EVALS_CHANGED: %s\n' "$EVALS_CHANGED"
  printf 'CHECKS:\n'
  if [[ ${#CHECK_LINES[@]} -gt 0 ]]; then
    local line
    for line in "${CHECK_LINES[@]}"; do
      printf '%s\n' "$line"
    done
  fi
  if [[ ${#HIGH_RISK_SKIPS[@]} -gt 0 ]]; then
    printf 'HIGH_RISK_SKIPS: %s\n' "$(join_comma "${HIGH_RISK_SKIPS[@]}")"
  else
    printf 'HIGH_RISK_SKIPS: none\n'
  fi
  if [[ -n "${GATE_VERIFY_HINT:-}" ]]; then
    printf 'VERIFY_HINT: %s\n' "$GATE_VERIFY_HINT"
  fi
  printf '%s\n' "$tested_line"
  printf 'LOG_DIR: %s\n' "$LOG_DIR"

  if [[ ${#FAILED_LOGS[@]} -gt 0 ]]; then
    printf '\nFAILURE TAILS:\n'
    local entry fname flog
    for entry in "${FAILED_LOGS[@]}"; do
      fname="${entry%%|*}"
      flog="${entry#*|}"
      printf -- '--- %s (%s) ---\n' "$fname" "$flog"
      tail -n 25 "$flog" || true
    done
    exit 1
  fi
  exit 0
}

if [[ "$BASE_REF" != "$EMPTY_TREE" && "$BASE_REF" != "HEAD~1" && "$HAS_HEAD" -eq 1 ]]; then
  if ! git merge-base --is-ancestor "$BASE_REF" HEAD 2>/dev/null; then
    BEHIND_TARGET=1
    record_check "up-to-date" "FAIL"
    utd_log="$LOG_DIR/up-to-date.log"
    printf 'update from %s and re-run the gate\n' "$BASE_REF" > "$utd_log"
    FAILED_LOGS+=("up-to-date|${utd_log}")
    FAILURES=$((FAILURES + 1))

    mt_rc=0
    git merge-tree --write-tree "$BASE_REF" HEAD >/dev/null 2>&1 || mt_rc=$?
    if [[ "$mt_rc" -eq 1 ]]; then
      record_check "conflicts" "FAIL"
      cf_log="$LOG_DIR/conflicts.log"
      printf 'merge conflicts with %s\n' "$BASE_REF" > "$cf_log"
      FAILED_LOGS+=("conflicts|${cf_log}")
      FAILURES=$((FAILURES + 1))
    elif [[ "$mt_rc" -gt 1 ]]; then
      record_check "conflicts" "SKIP (git merge-tree unsupported)"
    fi

    emit_report
  fi
fi

# Load optional .gate.conf overrides (language commands & semgrep config only)
if [[ -f ".gate.conf" ]]; then
  # shellcheck disable=SC1091
  source ".gate.conf"
fi

detect_node_pm() {
  local dir="$1"
  if [[ -f "$dir/pnpm-lock.yaml" ]] && command -v pnpm >/dev/null 2>&1; then
    echo "pnpm"
  elif [[ -f "$dir/yarn.lock" ]] && command -v yarn >/dev/null 2>&1; then
    echo "yarn"
  elif { [[ -f "$dir/bun.lock" ]] || [[ -f "$dir/bun.lockb" ]]; } && command -v bun >/dev/null 2>&1; then
    echo "bun"
  elif command -v npm >/dev/null 2>&1; then
    echo "npm"
  else
    echo ""
  fi
}

pkg_has_script() {
  local pkg_json="$1" script_name="$2"
  jq -e --arg s "$script_name" '.scripts[$s] != null' "$pkg_json" >/dev/null 2>&1
}

run_node_dir_checks() {
  local dir="$1" label_prefix="$2" is_root="$3"
  local pkg="$dir/package.json"
  local pm
  pm="$(detect_node_pm "$dir")"
  if [[ -z "$pm" ]]; then
    record_check "${label_prefix}node" "SKIP (no node package manager)"
    return 0
  fi

  local run_prefix
  run_prefix="cd $(printf '%q' "$dir") && $pm run"

  if [[ "$is_root" -eq 0 || -z "${GATE_TYPECHECK_CMD+x}" ]]; then
    if pkg_has_script "$pkg" "typecheck"; then
      LANG_CHECKS_RAN=1
      run_check "${label_prefix}typecheck" "$run_prefix typecheck" || true
    fi
  fi

  if [[ "$is_root" -eq 0 || -z "${GATE_LINT_CMD+x}" ]]; then
    if pkg_has_script "$pkg" "check"; then
      LANG_CHECKS_RAN=1
      run_check "${label_prefix}check" "$run_prefix check" || true
    elif pkg_has_script "$pkg" "lint"; then
      LANG_CHECKS_RAN=1
      run_check "${label_prefix}lint" "$run_prefix lint" || true
    fi
  fi

  if [[ "$is_root" -eq 0 || -z "${GATE_TEST_CMD+x}" ]]; then
    if pkg_has_script "$pkg" "verify:fast"; then
      LANG_CHECKS_RAN=1
      run_check "${label_prefix}verify:fast" "$run_prefix verify:fast" || true
    elif pkg_has_script "$pkg" "test"; then
      LANG_CHECKS_RAN=1
      run_check "${label_prefix}test" "$run_prefix test" || true
    fi
  fi
}

# Detect workspace globs from pnpm-workspace.yaml (packages: only) or root package.json
WORKSPACE_PATTERNS=()
if [[ -f "pnpm-workspace.yaml" ]]; then
  while IFS= read -r pat; do
    [[ -n "$pat" ]] && WORKSPACE_PATTERNS+=("$pat")
  done < <(python3 -c '
import re
in_packages = False
for raw in open("pnpm-workspace.yaml", encoding="utf-8"):
    stripped = raw.strip()
    if not stripped or stripped.startswith("#"):
        continue
    if not raw[0].isspace():
        in_packages = bool(re.match(r"^packages\s*:", stripped))
        continue
    if not in_packages:
        continue
    m = re.match(r"^-\s*[\"\x27]?([^\"\x27#\n]+)[\"\x27]?", stripped)
    if m:
        p = m.group(1).strip()
        if p.startswith("!"):
            continue
        while p.startswith("./"):
            p = p[2:]
        p = p.rstrip("/")
        if p:
            print(p)
' 2>/dev/null || true)
fi
if [[ -f "package.json" ]]; then
  while IFS= read -r pat; do
    [[ -z "$pat" || "$pat" == !* ]] && continue
    while [[ "$pat" == ./* ]]; do pat="${pat#./}"; done
    pat="${pat%/}"
    [[ -n "$pat" ]] && WORKSPACE_PATTERNS+=("$pat")
  done < <(jq -r 'if (.workspaces | type) == "array" then .workspaces[] elif (.workspaces.packages | type) == "array" then .workspaces.packages[] else empty end' package.json 2>/dev/null || true)
fi

is_in_workspace() {
  local rel_dir="$1"
  [[ ${#WORKSPACE_PATTERNS[@]} -eq 0 ]] && return 1
  local pat
  for pat in "${WORKSPACE_PATTERNS[@]}"; do
    # shellcheck disable=SC2053
    if [[ "$rel_dir" == $pat ]]; then
      return 0
    fi
  done
  return 1
}

# 1. Explicit .gate.conf overrides always run regardless of package.json or Node PM availability
if [[ -n "${GATE_TYPECHECK_CMD:-}" ]]; then
  LANG_CHECKS_RAN=1
  run_check "typecheck" "$GATE_TYPECHECK_CMD" || true
fi
if [[ -n "${GATE_LINT_CMD:-}" ]]; then
  LANG_CHECKS_RAN=1
  run_check "lint" "$GATE_LINT_CMD" || true
fi
if [[ -n "${GATE_BUILD_CMD:-}" ]]; then
  LANG_CHECKS_RAN=1
  run_check "build" "$GATE_BUILD_CMD" || true
fi
if [[ -n "${GATE_TEST_CMD:-}" ]]; then
  LANG_CHECKS_RAN=1
  run_check "test" "$GATE_TEST_CMD" || true
fi

# 2. Polyglot root language runners (run all applicable root runners)
ROOT_NODE_RAN=0
if [[ -f "package.json" ]]; then
  ROOT_NODE_RAN=1
  run_node_dir_checks "$REPO_ROOT" "" 1
fi

ROOT_PY_RAN=0
if [[ -f "pyproject.toml" || -f "pytest.ini" ]]; then
  if [[ -z "${GATE_TEST_CMD+x}" ]]; then
    if [[ -f "uv.lock" ]] && command -v uv >/dev/null 2>&1; then
      ROOT_PY_RAN=1
      LANG_CHECKS_RAN=1
      run_check "pytest" "uv run pytest" || true
    elif command -v pytest >/dev/null 2>&1; then
      ROOT_PY_RAN=1
      LANG_CHECKS_RAN=1
      run_check "pytest" "pytest" || true
    else
      record_check "pytest" "SKIP (pytest not installed)"
    fi
  fi
  if [[ -z "${GATE_LINT_CMD+x}" ]]; then
    if [[ -f "uv.lock" ]] && command -v uv >/dev/null 2>&1 && uv run --no-sync ruff --version >/dev/null 2>&1; then
      LANG_CHECKS_RAN=1
      run_check "ruff" "uv run --no-sync ruff check ." || true
    elif command -v ruff >/dev/null 2>&1; then
      LANG_CHECKS_RAN=1
      run_check "ruff" "ruff check ." || true
    elif [[ -f "ruff.toml" || -f ".ruff.toml" ]] || grep -q '^\[tool\.ruff' pyproject.toml 2>/dev/null; then
      record_check "ruff" "SKIP (ruff not installed)"
    fi
  fi
fi

if [[ -f "go.mod" && -z "${GATE_TEST_CMD+x}" ]]; then
  if command -v go >/dev/null 2>&1; then
    LANG_CHECKS_RAN=1
    run_check "go-test" "go test ./..." || true
  else
    record_check "go-test" "SKIP (go not installed)"
  fi
fi

if [[ -f "Cargo.toml" && -z "${GATE_TEST_CMD+x}" ]]; then
  if command -v cargo >/dev/null 2>&1; then
    LANG_CHECKS_RAN=1
    run_check "cargo-test" "cargo test" || true
  else
    record_check "cargo-test" "SKIP (cargo not installed)"
  fi
fi

# 3. Touched non-workspace subdirectories (e.g., web/, frontend/, mobile/, gtasks-mcp/)
CHECKED_SUBDIRS=()
if [[ ${#CHANGED_FILES[@]} -gt 0 ]]; then
  for f in "${CHANGED_FILES[@]}"; do
    [[ "$f" != */* ]] && continue
    top="${f%%/*}"
    sub_candidates=("$top")
    rest="${f#*/}"
    if [[ "$rest" == */* ]]; then
      sub_candidates+=("${top}/${rest%%/*}")
    fi
    for sub in "${sub_candidates[@]}"; do
      if [[ ${#CHECKED_SUBDIRS[@]} -gt 0 ]] && array_contains "$sub" "${CHECKED_SUBDIRS[@]}"; then
        continue
      fi
      CHECKED_SUBDIRS+=("$sub")
      if [[ -f "$sub/package.json" ]]; then
        if [[ "$ROOT_NODE_RAN" -eq 1 ]] && is_in_workspace "$sub"; then
          continue
        fi
        run_node_dir_checks "$REPO_ROOT/$sub" "${sub}:" 0
      elif [[ "$ROOT_PY_RAN" -eq 0 && -z "${GATE_TEST_CMD+x}" && -f "$sub/pyproject.toml" ]]; then
        if [[ -f "$sub/uv.lock" ]] && command -v uv >/dev/null 2>&1; then
          LANG_CHECKS_RAN=1
          run_check "${sub}:pytest" "cd $(printf '%q' "$REPO_ROOT/$sub") && uv run pytest" || true
        elif command -v pytest >/dev/null 2>&1; then
          LANG_CHECKS_RAN=1
          run_check "${sub}:pytest" "cd $(printf '%q' "$REPO_ROOT/$sub") && pytest" || true
        else
          record_check "${sub}:pytest" "SKIP (pytest not installed)"
        fi
      fi
    done
  done
fi

if [[ "$HAS_NON_DOC_CODE" -eq 1 && "$LANG_CHECKS_RAN" -eq 0 ]]; then
  record_check "tests" "WARN (no test runner detected; add .gate.conf)"
fi

# 4. Always-run infra & security checks
if [[ "$TF_CHANGED" -eq 1 ]]; then
  if command -v terraform >/dev/null 2>&1; then
    run_check "terraform-fmt" "terraform fmt -check -recursive" || true
  else
    record_check "terraform-fmt" "SKIP (terraform not installed)"
  fi
fi

if [[ ${#SH_CHANGED[@]} -gt 0 ]]; then
  if command -v shellcheck >/dev/null 2>&1; then
    sh_cmd="shellcheck -x --severity=warning"
    for sf in "${SH_CHANGED[@]}"; do
      sh_cmd+=" $(printf '%q' "$sf")"
    done
    run_check "shellcheck" "$sh_cmd" || true
  else
    record_check "shellcheck" "SKIP (shellcheck not installed)"
  fi
fi

# Built-in zero-dependency secret scan on changed files
secret_log="$LOG_DIR/secrets-regex.log"
: > "$secret_log"
secret_hit=0
if [[ ${#CHANGED_FILES[@]} -gt 0 ]]; then
  for f in "${CHANGED_FILES[@]}"; do
    base_name="$(basename "$f")"
    case "$base_name" in
      .env|.env.*|.dev.vars|.dev.vars.*)
        case "$base_name" in
          *.example|*.sample|*.template) ;;
          *)
            printf 'Forbidden secret file changed: %s\n' "$f" >> "$secret_log"
            secret_hit=1
            ;;
        esac
        ;;
    esac
    if [[ -f "$f" ]]; then
      while IFS= read -r hit_line; do
        [[ -z "$hit_line" ]] && continue
        printf 'Secret pattern matched in %s:%s (redacted)\n' "$f" "$hit_line" >> "$secret_log"
        secret_hit=1
      done < <(grep -nE -- '-----BEGIN (RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----|ghp_[A-Za-z0-9]{36}|AKIA[0-9A-Z]{16}|sk_live_[0-9a-zA-Z]{24}' "$f" 2>/dev/null | cut -d: -f1 || true)
    fi
  done
fi
if [[ "$secret_hit" -eq 1 ]]; then
  record_check "secrets-regex" "FAIL"
  FAILED_LOGS+=("secrets-regex|${secret_log}")
  FAILURES=$((FAILURES + 1))
else
  record_check "secrets-regex" "PASS"
fi

# Delta-scoped gitleaks (required)
gl_log="$LOG_DIR/gitleaks.log"
gl_bin="$(bash "$SCRIPT_DIR/ensure-gitleaks.sh" 2>"$gl_log" || true)"
if [[ -n "$gl_bin" && -x "$gl_bin" ]]; then
  gl_ok=1
  if [[ "$BASE_REF" == "$EMPTY_TREE" && "$HAS_HEAD" -eq 1 ]]; then
    if ! "$gl_bin" git --no-banner --redact --log-opts="HEAD" >"$gl_log" 2>&1; then
      gl_ok=0
    fi
  elif [[ "$BASE_REF" != "$EMPTY_TREE" ]] && [[ "$(git rev-list --count "${MERGE_BASE}..HEAD" 2>/dev/null || echo 0)" -gt 0 ]]; then
    if ! "$gl_bin" git --no-banner --redact --log-opts="${MERGE_BASE}..HEAD" >"$gl_log" 2>&1; then
      gl_ok=0
    fi
  fi
  if [[ "$gl_ok" -eq 1 ]] && [[ -n "$(git diff --cached --name-only 2>/dev/null || true)" ]]; then
    if ! "$gl_bin" protect --staged --no-banner --redact >>"$gl_log" 2>&1; then
      gl_ok=0
    fi
  fi
  if [[ "$gl_ok" -eq 1 ]]; then
    record_check "gitleaks" "PASS"
  else
    record_check "gitleaks" "FAIL"
    FAILED_LOGS+=("gitleaks|${gl_log}")
    FAILURES=$((FAILURES + 1))
  fi
else
  record_check "gitleaks" "FAIL"
  FAILED_LOGS+=("gitleaks|${gl_log}")
  FAILURES=$((FAILURES + 1))
fi

# Offline-safe, telemetry-off Semgrep scoped to changed files
EXISTING_CHANGED=()
if [[ ${#CHANGED_FILES[@]} -gt 0 ]]; then
  for f in "${CHANGED_FILES[@]}"; do
    [[ -f "$f" ]] && EXISTING_CHANGED+=("$f")
  done
fi
if [[ ${#EXISTING_CHANGED[@]} -gt 0 ]]; then
  if command -v semgrep >/dev/null 2>&1; then
    sg_log="$LOG_DIR/semgrep.log"
    sg_rc=0
    sg_cfg_str="${GATE_SEMGREP_CONFIG:-p/default p/secrets p/github-actions}"
    sg_config_args=()
    for sg_c in $sg_cfg_str; do
      sg_config_args+=(--config "$sg_c")
    done
    semgrep --metrics=off "${sg_config_args[@]}" --error "${EXISTING_CHANGED[@]}" >"$sg_log" 2>&1 || sg_rc=$?
    if [[ "$sg_rc" -eq 0 ]]; then
      record_check "semgrep" "PASS"
    elif [[ "$sg_rc" -eq 1 ]]; then
      record_check "semgrep" "FAIL"
      FAILED_LOGS+=("semgrep|${sg_log}")
      FAILURES=$((FAILURES + 1))
    elif grep -qiE 'could not connect|connection error|failed to download|network|offline|timed out|invalid configuration|unable to fetch|name resolution|max retries|http error|cannot create auto config|semgrep\.dev' "$sg_log"; then
      record_check "semgrep" "SKIP (offline/config unavailable)"
      if [[ "$RISK" == "HIGH" ]]; then
        HIGH_RISK_SKIPS+=("semgrep")
      fi
    else
      record_check "semgrep" "FAIL"
      FAILED_LOGS+=("semgrep|${sg_log}")
      FAILURES=$((FAILURES + 1))
    fi
  else
    record_check "semgrep" "SKIP (semgrep not installed)"
    if [[ "$RISK" == "HIGH" ]]; then
      HIGH_RISK_SKIPS+=("semgrep")
    fi
  fi
fi

# Diff-scoped inline comment-block check (WARN only; set GATE_MAX_COMMENT_LINES=0 in .gate.conf to disable)
MAX_COMMENT_LINES="${GATE_MAX_COMMENT_LINES:-4}"
if [[ "$MAX_COMMENT_LINES" =~ ^[1-9][0-9]*$ ]] && [[ ${#EXISTING_CHANGED[@]} -gt 0 ]] && command -v python3 >/dev/null 2>&1; then
  comment_log="$LOG_DIR/comments.log"
  comment_base="$MERGE_BASE"
  [[ "$BASE_REF" == "$EMPTY_TREE" ]] && comment_base="$EMPTY_TREE"
  untracked_list="$LOG_DIR/untracked.txt"
  git ls-files --others --exclude-standard > "$untracked_list" 2>/dev/null || : > "$untracked_list"
  if python3 - "$comment_base" "$HAS_HEAD" "$MAX_COMMENT_LINES" "$untracked_list" > "$comment_log" 2>/dev/null <<'PYEOF'
import os, re, subprocess, sys

base_ref, has_head, max_lines, untracked_path = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), sys.argv[4]
CODE_EXTS = {
    ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".sh", ".go",
    ".rs", ".tf", ".swift", ".kt", ".java", ".c", ".cpp", ".h", ".css", ".scss", ".sql",
}
DIRECTIVE_RE = re.compile(r"(shellcheck|biome-ignore|eslint-disable|noqa|type:\s*ignore|pragma:|@ts-)", re.I)
LICENSE_RE = re.compile(r"(copyright|spdx-license-identifier|licensed under|apache license|mit license)", re.I)

def is_code_file(path):
    _, ext = os.path.splitext(path.lower())
    return ext in CODE_EXTS

def is_inline_comment(path, lineno, line):
    s = line.strip()
    if not s:
        return False
    if s.startswith(("/**", "/*", "*/", "*", '"""', "'''")):
        return False
    if lineno <= 15 and (s.startswith("#!") or LICENSE_RE.search(s)):
        return False
    if DIRECTIVE_RE.search(s):
        return False
    ext = os.path.splitext(path.lower())[1]
    if ext == ".sql":
        return s.startswith("--")
    if ext in {".py", ".sh", ".tf"}:
        return s.startswith("#")
    return s.startswith("//")

def scan_added_lines(path, added):
    hits = []
    run_start = None
    run_len = 0
    prev_no = None
    for lineno, text in added:
        if is_inline_comment(path, lineno, text):
            if prev_no is not None and lineno == prev_no + 1:
                run_len += 1
            else:
                if run_len > max_lines:
                    hits.append((path, run_start, run_len))
                run_start = lineno
                run_len = 1
            prev_no = lineno
        else:
            if run_len > max_lines:
                hits.append((path, run_start, run_len))
            run_start = None
            run_len = 0
            prev_no = None
    if run_len > max_lines:
        hits.append((path, run_start, run_len))
    return hits

diff_cmd = ["git", "diff", "-U0", "--no-color", base_ref] if has_head else ["git", "diff", "--cached", "-U0", "--no-color"]
proc = subprocess.run(diff_cmd, capture_output=True, text=True, check=False)

per_file = {}
cur_file = None
cur_line = 0
for raw in proc.stdout.splitlines():
    if raw.startswith("+++ b/"):
        cur_file = raw[6:]
        per_file.setdefault(cur_file, [])
    elif raw.startswith("@@ "):
        m = re.search(r"\+(\d+)", raw)
        cur_line = int(m.group(1)) if m else 0
    elif cur_file and raw.startswith("+") and not raw.startswith("+++"):
        per_file[cur_file].append((cur_line, raw[1:]))
        cur_line += 1

if os.path.isfile(untracked_path):
    with open(untracked_path, encoding="utf-8", errors="ignore") as uf:
        for rel in (ln.strip() for ln in uf if ln.strip()):
            if rel not in per_file and is_code_file(rel) and os.path.isfile(rel):
                with open(rel, encoding="utf-8", errors="ignore") as cf:
                    per_file[rel] = [(idx, ln.rstrip("\n")) for idx, ln in enumerate(cf, 1)]

all_hits = []
for path, added in sorted(per_file.items()):
    if is_code_file(path) and added:
        all_hits.extend(scan_added_lines(path, added))

for path, start, length in all_hits:
    print(f"{path}:{start} ({length} lines)")
PYEOF
  then
    if [[ -s "$comment_log" ]]; then
      hit_count="$(wc -l < "$comment_log" | tr -d ' ')"
      hit_preview="$(head -n 3 "$comment_log" | paste -sd ', ' -)"
      record_check "comments" "WARN (${hit_count} block(s) > ${MAX_COMMENT_LINES} lines — move detail to docs/: ${hit_preview})"
    fi
  fi
fi

emit_report
