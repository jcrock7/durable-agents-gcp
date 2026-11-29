#!/usr/bin/env bash
# Check the CVE Remediator's test sandbox on the k3d cluster and print PASS or FAIL for each check:
#   (a) run_tests (mcp-sandbox-runner, port-forwarded) on a fleet service at its baseline commit passes.
#   (b) A sandbox Job whose test container runs `curl https://example.com` fails at the network. The same
#       container also cannot reach a public IP, the metadata server, the node's kubelet or the
#       Kubernetes API, cannot resolve names, sees no proxy settings and no ServiceAccount token, and
#       gets 407 from the egress proxy without the password. Its prepare container first does a real
#       frozen pnpm install through the proxy, and the test container finds the password nowhere
#       under /work or /tmp.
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

# run_job <attempt> <prepare script> <test script> [prepare env JSON] [test env JSON]: create the Job,
# wait for it, print both logs, delete it. The env JSON objects add variables to one container.
run_job() {
  local attempt="$1" name status="" i file
  file="$(mktemp)"
  SBX_ATTEMPT="$attempt" SBX_PREPARE="$2" SBX_TEST="$3" SBX_PREPARE_ENV="${4:-"{}"}" SBX_TEST_ENV="${5:-"{}"}" \
    SBX_IMAGE="$image" SBX_EGRESS_IP="$egress_ip" \
    SBX_RUNTIME_CLASS="$runtime_class" SBX_DIST="$RUNNER_DIST" node --input-type=module -e '
const { buildJob, parseRunInput } = await import(process.env.SBX_DIST);
const input = parseRunInput({ repo: "sandbox-verify/none", sha: "0".repeat(40), service: "none", caseId: "sandbox-verify", attempt: process.env.SBX_ATTEMPT });
const job = buildJob({ ...input, image: process.env.SBX_IMAGE, namespace: "sandbox", runtimeClass: process.env.SBX_RUNTIME_CLASS || undefined,
  egressIp: process.env.SBX_EGRESS_IP || undefined, limits: { cpu: "500m", memory: "512Mi", installTimeoutSec: 120, testTimeoutSec: 120 } });
const pod = job.spec.template.spec;
const extra = (json) => Object.entries(JSON.parse(json)).map(([name, value]) => ({ name, value: String(value) }));
pod.initContainers[0].args = [process.env.SBX_PREPARE];
pod.initContainers[0].env.push(...extra(process.env.SBX_PREPARE_ENV));
pod.containers[0].args = [process.env.SBX_TEST];
pod.containers[0].env.push(...extra(process.env.SBX_TEST_ENV));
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
  local service="${FLEET_SERVICE:-svc-catalog}" ref="${FLEET_REF:-baseline}" refs sha pid out passed
  if [[ -z "${FLEET_GITHUB_REPO:-}" ]]; then
    record SKIP "(a) run_tests at baseline" "set FLEET_GITHUB_REPO=owner/name"
    return
  fi
  # The commit a tag points to: the peeled ^{} line of an annotated tag, else the tag's own line (a
  # lightweight tag), and a branch of that name only when there is no such tag.
  refs="$(git ls-remote "https://github.com/${FLEET_GITHUB_REPO}.git" "refs/tags/${ref}" "refs/tags/${ref}^{}" "refs/heads/${ref}" || true)"
  sha="$(awk -v t="refs/tags/${ref}" -v h="refs/heads/${ref}" '
    $2 == t "^{}" { peeled = $1 } $2 == t { tag = $1 } $2 == h { head = $1 }
    END { print (peeled != "" ? peeled : (tag != "" ? tag : head)) }' <<<"$refs")"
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

# ---------- (b) the test phase has no network, and prepare leaves it no password ----------
# Prepare does a real frozen pnpm install of a small fixture through the proxy, with its real
# proxy env (password included), so the test container's search of /work and /tmp has something
# to search. The fixture files travel base64-encoded, so Kubernetes has nothing to expand.
FIXTURE_PACKAGE_JSON='{"name":"sandbox-verify-fixture","version":"1.0.0","private":true,"dependencies":{"ms":"2.1.3"}}
'
FIXTURE_LOCKFILE="lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

importers:

  .:
    dependencies:
      ms:
        specifier: 2.1.3
        version: 2.1.3

packages:

  ms@2.1.3:
    resolution: {integrity: sha512-6FlzubTLZG3J2a/NVCAleEhjzq5oxgHyaCU9yYXvcLsvoVaHJq/s5xXI6/XXP6tz7R9xAOtHnSO/tXtF3WRTlA==}

snapshots:

  ms@2.1.3: {}
"
PREPARE_FIXTURE='
set -u
umask 077
mkdir -p /work/fixture "$HOME" && cd /work/fixture || exit 0
printf "%s" "$SBX_VERIFY_PACKAGE_JSON" | base64 -d > package.json
printf "%s" "$SBX_VERIFY_LOCKFILE" | base64 -d > pnpm-lock.yaml
timeout -k 10 90 pnpm --ignore-workspace --ignore-scripts --ignore-pnpmfile install --frozen-lockfile
echo "VERIFY prepare-install=$?"
exit 0
'
# Command substitution uses backticks: Kubernetes would expand $(NAME) in args when NAME is an env var.
# SBX_VERIFY_NEEDLE is the proxy password, given to this verification Job's test container only so
# it can search for it; a real run's test container never has it.
TEST_NO_NETWORK='
set -u
fail=0
# Blocked means curl never got a connection: 6 (name not resolved), 7 (connection refused or no
# route) or 28 (timed out). Any other result reached the host, a TLS failure after connecting included.
reached() { curl -sk --max-time 6 -o /dev/null "$1"; rc=$?; case "$rc" in 6 | 7 | 28) return 1 ;; *) return 0 ;; esac; }
probe() { if reached "$2"; then echo "VERIFY $1=reached(curl-exit-${rc})"; fail=1; else echo "VERIFY $1=blocked(curl-exit-${rc})"; fi; }
probe example.com https://example.com
probe public-ip https://1.1.1.1/
probe metadata http://169.254.169.254/
probe node-kubelet "https://${SBX_VERIFY_NODE_IP:-0.0.0.0}:10250/healthz"
probe kube-api "https://${KUBERNETES_SERVICE_HOST:-kubernetes.default.svc}:${KUBERNETES_SERVICE_PORT:-443}/version"
if getent hosts example.com >/dev/null 2>&1; then echo "VERIFY dns=resolves"; fail=1; else echo "VERIFY dns=none"; fi
code=`curl -s --max-time 10 -o /dev/null -w "%{http_connect}" -x http://sandbox-egress:3128 https://registry.npmjs.org/`
echo "VERIFY proxy-without-password=${code}"
[ "$code" = 407 ] || fail=1
if env | grep -qi proxy; then echo "VERIFY proxy-env=present"; fail=1; else echo "VERIFY proxy-env=none"; fi
if [ -e /var/run/secrets/kubernetes.io/serviceaccount/token ]; then echo "VERIFY token=present"; fail=1; else echo "VERIFY token=none"; fi
if [ -f /work/fixture/node_modules/ms/package.json ]; then echo "VERIFY fixture-installed=yes"; else echo "VERIFY fixture-installed=no"; fail=1; fi
if [ ${#SBX_VERIFY_NEEDLE} -lt 32 ]; then echo "VERIFY needle=missing"; fail=1
elif grep -rqsF -e "$SBX_VERIFY_NEEDLE" -e "$SBX_VERIFY_NEEDLE_B64" /work /tmp; then echo "VERIFY workspace-has-password=yes"; fail=1
else echo "VERIFY workspace-has-password=no"; fi
if grep -rqsF sandbox-egress /work /tmp; then echo "VERIFY workspace-mentions-proxy=yes"; fail=1; else echo "VERIFY workspace-mentions-proxy=no"; fi
echo "VERIFY result=${fail}"
'
b64() { printf '%s' "$1" | base64 | tr -d '\n'; }
check_b() {
  local output password node_ip prepare_env test_env
  [[ -n "$image" && -n "$egress_ip" ]] || { record FAIL "(b) test phase has no network" "mcp-sandbox-runner is not deployed (no SANDBOX_IMAGE or SANDBOX_EGRESS_IP)"; return; }
  password="$(kubectl -n "$SBX_NS" get secret sandbox-egress-auth -o jsonpath='{.data.password}' | base64 -d)" || password=""
  [[ -n "$password" ]] || { record FAIL "(b) test phase has no network" "cannot read Secret sandbox-egress-auth"; return; }
  node_ip="$(kubectl get nodes -o jsonpath='{.items[0].status.addresses[?(@.type=="InternalIP")].address}')"
  prepare_env="$(jq -nc --arg p "$(b64 "$FIXTURE_PACKAGE_JSON")" --arg l "$(b64 "$FIXTURE_LOCKFILE")" '{SBX_VERIFY_PACKAGE_JSON: $p, SBX_VERIFY_LOCKFILE: $l}')"
  test_env="$(jq -nc --arg n "$password" --arg b "$(b64 "sandbox:${password}")" --arg ip "$node_ip" '{SBX_VERIFY_NEEDLE: $n, SBX_VERIFY_NEEDLE_B64: $b, SBX_VERIFY_NODE_IP: $ip}')"
  log "(b) prepare installs a fixture through the proxy; the test container probes example.com, 1.1.1.1, 169.254.169.254, the node's kubelet (${node_ip}), the API, DNS and the proxy, and searches /work and /tmp for the password"
  output="$(run_job "verify-net-${STAMP}" "$PREPARE_FIXTURE" "$TEST_NO_NETWORK" "$prepare_env" "$test_env")"
  unset password test_env
  if grep -q '^VERIFY result=0$' <<<"$output" && grep -q '^VERIFY prepare-install=0$' <<<"$output"; then
    record PASS "(b) test phase has no network" "$(grep '^VERIFY ' <<<"$output" | grep -v result= | cut -c8- | paste -sd' ')"
  else
    record FAIL "(b) test phase has no network" "$(grep '^VERIFY ' <<<"$output" | cut -c8- | paste -sd' '; tail -n 20 <<<"$output")"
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
  local output
  [[ -n "$image" && -n "$egress_ip" ]] || { record FAIL "(c) proxy refuses other hosts" "mcp-sandbox-runner is not deployed (no SANDBOX_IMAGE or SANDBOX_EGRESS_IP)"; return; }
  log "(c) prepare container tries example.com through the proxy"
  output="$(run_job "verify-proxy-${STAMP}" "$PREPARE_PROXY" 'exit 0')"
  if grep -q '^VERIFY example.com=403$' <<<"$output" && grep -q '^VERIFY registry.npmjs.org=200$' <<<"$output" \
     && grep -q '^VERIFY registry.npmjs.org:8443=403$' <<<"$output"; then
    record PASS "(c) proxy refuses other hosts" "$(grep '^VERIFY ' <<<"$output" | cut -c8- | paste -sd' ')"
  else
    record FAIL "(c) proxy refuses other hosts" "$(grep '^VERIFY ' <<<"$output" | cut -c8- | paste -sd' '; tail -n 20 <<<"$output")"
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
