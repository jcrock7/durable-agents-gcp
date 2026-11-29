#!/usr/bin/env bash
# Check the CVE Remediator's test sandbox on the k3d cluster and print PASS or FAIL for each check:
#   (a) run_tests (mcp-sandbox-runner, port-forwarded) on a fleet service at its baseline commit passes.
#   (b) A sandbox Job whose test container runs `curl https://example.com` fails at the network. The same
#       container also cannot resolve names, sees no proxy settings, no ServiceAccount token and no
#       Kubernetes API, and gets 407 from the egress proxy without the password.
#   (c) A sandbox Job whose prepare container runs `curl https://example.com` through the egress proxy
#       (with the password, as prepare always has it) is refused with 403 by the proxy. As controls,
#       registry.npmjs.org through the same proxy answers 200, and another port is refused.
# The Jobs in (b) and (c) are built by the runner's own buildJob (same labels, network, user and
# limits as a real run); only the two container scripts are replaced. They are deleted afterwards.
#
# Usage: FLEET_GITHUB_REPO=owner/name scripts/local/sandbox-verify.sh
#   FLEET_SERVICE  fleet service for (a), default svc-catalog
#   FLEET_REF      tag or branch to test in (a), default baseline
# Without FLEET_GITHUB_REPO, (a) is reported as SKIP and (b) and (c) still run.
source "$(dirname "${BASH_SOURCE[0]}")/../lib/common.sh"
source "$(dirname "${BASH_SOURCE[0]}")/../lib/k8s.sh"

refuse_root
require_cmd kubectl node pnpm curl jq git
load_env

SBX_NS=sandbox
CLUSTER="${K3D_CLUSTER_NAME:-agents-local}"
RUNNER_DIST="${REPO_ROOT}/apps/mcp-sandbox-runner/dist/index.js"
STAMP="$(date -u +%Y%m%d%H%M%S)"
results=()
record() { # record <PASS|FAIL|SKIP> <check> <detail>
  results+=("$1 $2: $3")
  printf '%s %s: %s\n' "$1" "$2" "$3"
}

ctx="$(kubectl config current-context 2>/dev/null || true)"
[[ "$ctx" == "k3d-${CLUSTER}" ]] || die "kubectl context is '${ctx}', expected 'k3d-${CLUSTER}'. Run scripts/local/k3d-up.sh"

# The runner finds a Job's pods by batch.kubernetes.io/controller-uid, which Kubernetes sets from 1.27.
minor="$(kubectl version -o json | jq -r '.serverVersion.minor' | tr -dc '0-9')"
[[ "${minor:-0}" -ge 27 ]] || die "Kubernetes 1.${minor} is too old: the sandbox needs 1.27 or later"

log "building the sandbox runner package (for buildJob)"
(cd "$REPO_ROOT" && pnpm install --frozen-lockfile >/dev/null && pnpm exec tsc -b apps/mcp-sandbox-runner)

# The runner's settings, read from its Deployment so the test Jobs match what it creates.
runner_env="$(kubectl -n "$NS" get deployment mcp-sandbox-runner -o json 2>/dev/null \
  | jq -c '[.spec.template.spec.containers[] | select(.name == "sandbox-runner") | .env[]? | select(.value != null) | {(.name): .value}] | add // {}')" \
  || runner_env='{}'
image="$(jq -r '.SANDBOX_IMAGE // empty' <<<"$runner_env")"
egress_ip="$(jq -r '.SANDBOX_EGRESS_IP // empty' <<<"$runner_env")"
runtime_class="$(jq -r '.SANDBOX_RUNTIME_CLASS // empty' <<<"$runner_env")"

# run_job <attempt> <prepare script> <test script>: create the Job, wait for it, print both logs, delete it.
run_job() {
  local attempt="$1" name status="" i file
  file="$(mktemp)"
  SBX_ATTEMPT="$attempt" SBX_PREPARE="$2" SBX_TEST="$3" SBX_IMAGE="$image" SBX_EGRESS_IP="$egress_ip" \
    SBX_RUNTIME_CLASS="$runtime_class" SBX_DIST="$RUNNER_DIST" node --input-type=module -e '
const { buildJob, parseRunInput } = await import(process.env.SBX_DIST);
const input = parseRunInput({ repo: "sandbox-verify/none", sha: "0".repeat(40), service: "none", caseId: "sandbox-verify", attempt: process.env.SBX_ATTEMPT });
const job = buildJob({ ...input, image: process.env.SBX_IMAGE, namespace: "sandbox", runtimeClass: process.env.SBX_RUNTIME_CLASS || undefined,
  egressIp: process.env.SBX_EGRESS_IP || undefined, limits: { cpu: "500m", memory: "512Mi", installTimeoutSec: 120, testTimeoutSec: 120 } });
const pod = job.spec.template.spec;
pod.initContainers[0].args = [process.env.SBX_PREPARE];
pod.containers[0].args = [process.env.SBX_TEST];
console.log(JSON.stringify(job));
' > "$file"
  name="$(jq -r '.metadata.name' "$file")"
  kubectl create -f "$file" >/dev/null
  rm -f "$file"
  for i in $(seq 1 90); do
    status="$(kubectl -n "$SBX_NS" get job "$name" -o jsonpath='{.status.succeeded}/{.status.failed}' 2>/dev/null || true)"
    [[ "$status" == 1/* || "$status" == */1 ]] && break
    sleep 2
  done
  echo "--- prepare"
  kubectl -n "$SBX_NS" logs "job/${name}" -c prepare 2>&1 || true
  echo "--- test"
  kubectl -n "$SBX_NS" logs "job/${name}" -c test 2>&1 || true
  echo "--- job status ${status:-none}"
  kubectl -n "$SBX_NS" delete job "$name" --wait=false >/dev/null 2>&1 || true
}

# ---------- (a) run_tests on a fleet service at baseline ----------
check_a() {
  local service="${FLEET_SERVICE:-svc-catalog}" ref="${FLEET_REF:-baseline}" sha pid out passed
  if [[ -z "${FLEET_GITHUB_REPO:-}" ]]; then
    record SKIP "(a) run_tests at baseline" "set FLEET_GITHUB_REPO=owner/name"
    return
  fi
  sha="$(git ls-remote "https://github.com/${FLEET_GITHUB_REPO}.git" "refs/tags/${ref}^{}" "refs/tags/${ref}" "refs/heads/${ref}" | awk 'NR==1 {print $1}')"
  if [[ ! "$sha" =~ ^[0-9a-f]{40}$ ]]; then
    record FAIL "(a) run_tests at baseline" "could not resolve ${ref} in ${FLEET_GITHUB_REPO}"
    return
  fi
  kubectl -n "$NS" port-forward svc/mcp-sandbox-runner 18090:8080 >/dev/null 2>&1 &
  pid=$!
  for _ in $(seq 1 30); do (exec 3<>/dev/tcp/127.0.0.1/18090) 2>/dev/null && break; sleep 0.5; done
  log "(a) run_tests ${FLEET_GITHUB_REPO}@${sha:0:12} ${service} (takes a minute or two)"
  out="$(jq -nc --arg repo "$FLEET_GITHUB_REPO" --arg sha "$sha" --arg service "$service" --arg attempt "verify-${STAMP}" \
    '{jsonrpc: "2.0", id: 1, method: "tools/call", params: {name: "run_tests",
      arguments: {repo: $repo, sha: $sha, service: $service, caseId: "sandbox-verify", attempt: $attempt}}}' \
    | curl -sS --max-time 1200 -X POST http://localhost:18090/mcp \
        -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' --data-binary @- || true)"
  kill "$pid" 2>/dev/null || true
  passed="$(jq -r '.result.structuredContent.passed // empty' <<<"$out" 2>/dev/null || true)"
  if [[ "$passed" == "true" ]]; then
    record PASS "(a) run_tests at baseline" "$(jq -r '.result.structuredContent | "phase \(.phase), \(.summary.total) tests, \(.summary.failed) failed"' <<<"$out")"
  else
    record FAIL "(a) run_tests at baseline" "$(jq -r '.result.structuredContent // .result.content[0].text // .error.message // "no answer"' <<<"$out" 2>/dev/null | head -c 2000)"
  fi
}

# ---------- (b) the test phase has no network ----------
# Command substitution uses backticks: Kubernetes would expand $(NAME) in args when NAME is an env var.
TEST_NO_NETWORK='
set -u
fail=0
if curl -sS --max-time 10 -o /dev/null https://example.com; then echo "VERIFY direct=reached"; fail=1; else echo "VERIFY direct=blocked"; fi
if getent hosts example.com >/dev/null 2>&1; then echo "VERIFY dns=resolves"; fail=1; else echo "VERIFY dns=none"; fi
code=`curl -s --max-time 10 -o /dev/null -w "%{http_connect}" -x http://sandbox-egress:3128 https://registry.npmjs.org/`
echo "VERIFY proxy-without-password=${code}"
[ "$code" = 407 ] || fail=1
if env | grep -qi proxy; then echo "VERIFY proxy-env=present"; fail=1; else echo "VERIFY proxy-env=none"; fi
if [ -e /var/run/secrets/kubernetes.io/serviceaccount/token ]; then echo "VERIFY token=present"; fail=1; else echo "VERIFY token=none"; fi
if curl -sk --max-time 5 -o /dev/null "https://${KUBERNETES_SERVICE_HOST:-kubernetes.default.svc}:${KUBERNETES_SERVICE_PORT:-443}/version"; then echo "VERIFY kube-api=reached"; fail=1; else echo "VERIFY kube-api=blocked"; fi
if grep -rqs sandbox-egress /work /tmp; then echo "VERIFY workspace-mentions-proxy=yes"; fail=1; else echo "VERIFY workspace-mentions-proxy=no"; fi
echo "VERIFY result=${fail}"
'
check_b() {
  local log
  [[ -n "$image" && -n "$egress_ip" ]] || { record FAIL "(b) test phase has no network" "mcp-sandbox-runner is not deployed (no SANDBOX_IMAGE or SANDBOX_EGRESS_IP)"; return; }
  log "(b) test container tries example.com, DNS, the proxy without the password and the Kubernetes API"
  log="$(run_job "verify-net-${STAMP}" 'exit 0' "$TEST_NO_NETWORK")"
  if grep -q '^VERIFY result=0$' <<<"$log"; then
    record PASS "(b) test phase has no network" "$(grep '^VERIFY ' <<<"$log" | grep -v result= | cut -c8- | paste -sd' ')"
  else
    record FAIL "(b) test phase has no network" "$(grep '^VERIFY ' <<<"$log" | cut -c8- | paste -sd' '; tail -n 20 <<<"$log")"
  fi
}

# ---------- (c) the proxy refuses hosts off the allow-list ----------
PREPARE_PROXY='
set -u
denied=`curl -s --max-time 20 -o /dev/null -w "%{http_connect}" https://example.com`
echo "VERIFY example.com=${denied}"
allowed=`curl -s --max-time 20 -o /dev/null -w "%{http_code}" https://registry.npmjs.org/semver`
echo "VERIFY registry.npmjs.org=${allowed}"
port=`curl -s --max-time 20 -o /dev/null -w "%{http_connect}" https://registry.npmjs.org:8443/`
echo "VERIFY registry.npmjs.org:8443=${port}"
exit 0
'
check_c() {
  local log
  [[ -n "$image" && -n "$egress_ip" ]] || { record FAIL "(c) proxy refuses other hosts" "mcp-sandbox-runner is not deployed (no SANDBOX_IMAGE or SANDBOX_EGRESS_IP)"; return; }
  log "(c) prepare container tries example.com through the proxy"
  log="$(run_job "verify-proxy-${STAMP}" "$PREPARE_PROXY" 'exit 0')"
  if grep -q '^VERIFY example.com=403$' <<<"$log" && grep -q '^VERIFY registry.npmjs.org=200$' <<<"$log" \
     && grep -q '^VERIFY registry.npmjs.org:8443=403$' <<<"$log"; then
    record PASS "(c) proxy refuses other hosts" "$(grep '^VERIFY ' <<<"$log" | cut -c8- | paste -sd' ')"
  else
    record FAIL "(c) proxy refuses other hosts" "$(grep '^VERIFY ' <<<"$log" | cut -c8- | paste -sd' '; tail -n 20 <<<"$log")"
  fi
}

check_a
check_b
check_c

echo
log "summary:"
printf '  %s\n' "${results[@]%%:*}"
for r in "${results[@]}"; do [[ "$r" == FAIL* ]] && exit 1; done
exit 0
