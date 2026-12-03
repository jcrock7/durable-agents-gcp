#!/usr/bin/env bash
# Kubernetes helpers shared by scripts/local/apply-k8s.sh and scripts/gke/apply-k8s.sh.
# Source after common.sh.

NS="${NS:-agents}"

# Each agent's LiteLLM budget in USD per 30 days. Adding an agent: add it here.
AGENT_BUDGETS_USD=(
  "research-summarize=2"
  "invoice-exception-resolver=3"
  "cve-remediator=3"
  "finops-cost-sentinel=3"
  # create-agent: budgets
)

# Install the CloudNativePG operator (pinned in platform/services/postgres/operator) and wait for it.
install_cnpg_operator() {
  log "installing the CloudNativePG operator"
  kubectl apply --server-side --force-conflicts -k "${REPO_ROOT}/platform/services/postgres/operator" >/dev/null
  kubectl -n cnpg-system rollout status deployment/cnpg-controller-manager --timeout=5m
}

# apply_secret <name> <type> key=value...   (idempotent; values never printed)
apply_secret() {
  local name="$1" type="$2"; shift 2
  local args=()
  for kv in "$@"; do args+=("--from-literal=${kv}"); done
  kubectl -n "$NS" create secret generic "$name" --type="$type" "${args[@]}" \
    --dry-run=client -o yaml | kubectl apply -f - >/dev/null
}

random_password() {
  # tr is killed by SIGPIPE when head has enough; '|| true' keeps pipefail from failing the script.
  { LC_ALL=C tr -dc 'A-Za-z0-9' </dev/urandom || true; } | head -c "${1:-32}"
}

# Platform secrets: pg-app, pg-litellm (CloudNativePG basic-auth) and litellm (master key, DB URL).
#   ensure_platform_secrets gsm    -> values from Secret Manager (GKE; created by the foundation Terraform)
#   ensure_platform_secrets local  -> random values, generated once and kept in the cluster (k3d)
ensure_platform_secrets() {
  local source="$1" app_pw litellm_pw master_key
  if [[ "$source" == "gsm" ]]; then
    local get=(gcloud secrets versions access latest --project "$PROJECT_ID")
    app_pw="$("${get[@]}" --secret postgres-app-password)"
    litellm_pw="$("${get[@]}" --secret postgres-litellm-password)"
    master_key="$("${get[@]}" --secret litellm-master-key)"
  else
    if kubectl -n "$NS" get secret pg-litellm litellm pg-app >/dev/null 2>&1; then
      log "local secrets already exist; keeping them"
      return 0
    fi
    app_pw="$(random_password 32)"
    litellm_pw="$(random_password 32)"
    master_key="sk-$(random_password 40)"
  fi
  [[ -n "$app_pw" && -n "$litellm_pw" && -n "$master_key" ]] || die "could not read platform secrets"

  apply_secret pg-app kubernetes.io/basic-auth "username=app" "password=${app_pw}"
  apply_secret pg-litellm kubernetes.io/basic-auth "username=litellm" "password=${litellm_pw}"
  apply_secret litellm Opaque "master-key=${master_key}" \
    "database-url=postgresql://litellm:${litellm_pw}@agents-pg-rw:5432/litellm"
  log "platform secrets in place: pg-app, pg-litellm, litellm"
}

# LiteLLM Admin UI account. Sign-in with the master key is turned off
# (general_settings.disable_env_credential_login), so this database user is the only way in.
# LiteLLM doesn't let an admin set another user's password: it issues an invitation link where
# the user chooses their own, so no UI password is stored anywhere. Until a password is set,
# each run prints a fresh link (valid 7 days). Run after LiteLLM is ready.
# litellm_user_exists <user_id>: "t" if LiteLLM's database has the user, else "f". Read from the
# database because /user/info answers 200 with a placeholder for unknown users (LiteLLM v1.106).
litellm_user_exists() {
  local primary
  primary="$(kubectl -n "$NS" get cluster.postgresql.cnpg.io/agents-pg -o jsonpath='{.status.currentPrimary}')"
  kubectl -n "$NS" exec "$primary" -c postgres -- psql -tAq litellm -c \
    "select exists (select 1 from \"LiteLLM_UserTable\" where user_id = '$1')"
}

ensure_litellm_ui_admin() {
  local primary has_password invitation
  primary="$(kubectl -n "$NS" get cluster.postgresql.cnpg.io/agents-pg -o jsonpath='{.status.currentPrimary}')"
  has_password="$(kubectl -n "$NS" exec "$primary" -c postgres -- psql -tAq litellm -c \
    "select password is not null from \"LiteLLM_UserTable\" where user_id = 'ui-admin'")"
  if [[ "$has_password" == "t" ]]; then
    log "LiteLLM UI: sign in as 'admin' with the password you chose"
    return 0
  fi
  # The invitation records its creator, and the master key acts as user "default_user_id", which a
  # fresh database doesn't have (foreign key on LiteLLM_InvitationLink.created_by).
  invitation="$(kubectl -n "$NS" exec deploy/litellm -c litellm -- env \
    "USER_EXISTS=$(litellm_user_exists ui-admin)" "CREATOR_EXISTS=$(litellm_user_exists default_user_id)" python -c '
import json, os, urllib.request, urllib.error
headers = {"Authorization": "Bearer " + os.environ["LITELLM_MASTER_KEY"], "Content-Type": "application/json"}
def call(path, body=None):
    req = urllib.request.Request("http://localhost:4000" + path, headers=headers,
                                 data=None if body is None else json.dumps(body).encode())
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.load(r)
if os.environ["USER_EXISTS"] != "t":
    call("/user/new", {"user_id": "ui-admin", "user_email": "admin",
                       "user_role": "proxy_admin", "auto_create_key": False})
if os.environ["CREATOR_EXISTS"] != "t":
    call("/user/new", {"user_id": "default_user_id", "user_role": "proxy_admin", "auto_create_key": False})
print(call("/invitation/new", {"user_id": "ui-admin"})["id"])
')"
  log "LiteLLM UI: set the admin password (link valid 7 days), with the LiteLLM port-forward running:"
  log "  http://localhost:4000/ui/onboarding?invitation_id=${invitation}"
}

# One LiteLLM virtual key per agent (models fast and smart only, with the budget above), stored in
# Secret litellm-agent-keys as LITELLM_KEY_<AGENT>. The worker reads that Secret; it never sees
# the master key. Existing keys are kept while LiteLLM still knows them; a key that's missing or
# unknown (for example after a fresh database) is replaced and the worker restarted to pick it up.
# Key values are passed on stdin and never printed.
ensure_litellm_agent_keys() {
  local existing='{}' request keys
  if kubectl -n "$NS" get secret litellm-agent-keys >/dev/null 2>&1; then
    existing="$(kubectl -n "$NS" get secret litellm-agent-keys -o json | jq -c '.data | map_values(@base64d)')"
  fi
  request="$(printf '%s\n' "${AGENT_BUDGETS_USD[@]}" | jq -Rnc --argjson existing "$existing" '
    {existing: $existing,
     agents: [inputs | split("=") | {name: .[0], budget: (.[1] | tonumber),
              env: ("LITELLM_KEY_" + (.[0] | ascii_upcase | gsub("-"; "_")))}]}')"

  keys="$(kubectl -n "$NS" exec -i deploy/litellm -c litellm -- python -c '
import json, os, sys, urllib.request, urllib.error
req = json.load(sys.stdin)
headers = {"Authorization": "Bearer " + os.environ["LITELLM_MASTER_KEY"], "Content-Type": "application/json"}
def call(path, body=None):
    r = urllib.request.Request("http://localhost:4000" + path, headers=headers,
                               data=None if body is None else json.dumps(body).encode())
    with urllib.request.urlopen(r, timeout=60) as resp:
        return json.load(resp)
out, changed = {}, []
for agent in req["agents"]:
    key = req["existing"].get(agent["env"])
    if key:
        try:
            call("/key/info?key=" + key)
            out[agent["env"]] = key
            continue
        except urllib.error.HTTPError:
            pass
    alias = "agent-" + agent["name"]
    try:
        call("/key/delete", {"key_aliases": [alias]})
    except urllib.error.HTTPError:
        pass
    created = call("/key/generate", {"key_alias": alias, "models": ["fast", "smart"],
        "max_budget": agent["budget"], "budget_duration": "30d", "metadata": {"agent": agent["name"]}})
    out[agent["env"]] = created["key"]
    changed.append(agent["name"])
print(json.dumps({"keys": out, "changed": changed}))
' <<<"$request")"

  jq -r '.keys | to_entries[] | "\(.key)=\(.value)"' <<<"$keys" \
    | kubectl -n "$NS" create secret generic litellm-agent-keys --from-env-file=/dev/stdin --dry-run=client -o yaml \
    | kubectl apply -f - >/dev/null
  local changed
  changed="$(jq -r '.changed | join(", ")' <<<"$keys")"
  if [[ -n "$changed" ]]; then
    log "LiteLLM agent keys created: ${changed} (budgets: ${AGENT_BUDGETS_USD[*]} USD/30 days)"
    kubectl -n "$NS" rollout restart deployment/worker >/dev/null 2>&1 || true
  else
    log "LiteLLM agent keys in place"
  fi
}

# The worker starts once Secret litellm-agent-keys exists, so wait for it after the keys.
wait_for_worker() {
  log "waiting for the agent worker"
  kubectl -n "$NS" rollout status deployment/worker --timeout=5m \
    || warn "worker not ready yet: kubectl -n $NS logs deploy/worker"
}

# Wait for Postgres, Temporal and LiteLLM, reporting rather than failing on slow starts.
wait_for_services() {
  log "waiting for Postgres (first start takes a few minutes)"
  kubectl -n "$NS" wait cluster.postgresql.cnpg.io/agents-pg --for=condition=Ready --timeout=10m \
    || warn "Postgres not ready yet: kubectl -n $NS get cluster agents-pg"
  log "waiting for Temporal"
  kubectl -n "$NS" rollout status statefulset/temporal --timeout=5m \
    || warn "Temporal not ready yet: kubectl -n $NS describe pod -l app.kubernetes.io/name=temporal"
  log "waiting for LiteLLM (runs database migrations on first start)"
  kubectl -n "$NS" rollout status deployment/litellm --timeout=8m \
    || warn "LiteLLM not ready yet: kubectl -n $NS logs deploy/litellm"
}

# Postgres logins for the synthetic ERP's MCP servers (platform/mcp): erp_reader for erp-read,
# erp_writer for erp-write, erp_demo for the portal's demo controls. The data is synthetic, so on k3d and GKE alike the passwords are
# random, generated once and kept in the cluster. Values never printed.
ensure_erp_secrets() {
  local pair name user
  for pair in pg-erp-reader:erp_reader pg-erp-writer:erp_writer pg-erp-demo:erp_demo; do
    name="${pair%%:*}"
    user="${pair##*:}"
    kubectl -n "$NS" get secret "$name" >/dev/null 2>&1 && continue
    apply_secret "$name" kubernetes.io/basic-auth "username=${user}" "password=$(random_password 32)"
    log "created Secret ${name}"
  done
}

# Postgres logins for the FinOps Cost Sentinel's MCP servers: finops_reader for finops-read,
# finops_writer for finops-write. Synthetic data, so random passwords kept in the cluster, as above.
ensure_finops_secrets() {
  local pair name user
  for pair in pg-finops-reader:finops_reader pg-finops-writer:finops_writer; do
    name="${pair%%:*}"
    user="${pair##*:}"
    kubectl -n "$NS" get secret "$name" >/dev/null 2>&1 && continue
    apply_secret "$name" kubernetes.io/basic-auth "username=${user}" "password=$(random_password 32)"
    log "created Secret ${name}"
  done
}

# Load the FinOps Cost Sentinel's synthetic bill (schema, grants and data) into database "finops".
# The seed SQL is generated on this machine from the agent's seeded generator (same seed, same
# bill; no image carries it) and piped into the Postgres primary.
#   load_finops          load if the bill has no tables yet
#   load_finops force    drop and reload (resets every recorded answer and recommendation)
# FINOPS_SEED picks the generator seed (default 1117, the demo bill; the eval sets are in
# agents/technology/finops-cost-sentinel/evals/sets.json).
load_finops() {
  local primary loaded out
  kubectl -n "$NS" wait database.postgresql.cnpg.io/finops --for=jsonpath='{.status.applied}'=true --timeout=5m >/dev/null \
    || die "database finops not created: kubectl -n $NS describe database finops"
  primary="$(kubectl -n "$NS" get cluster.postgresql.cnpg.io/agents-pg -o jsonpath='{.status.currentPrimary}')"
  loaded="$(kubectl -n "$NS" exec "$primary" -c postgres -- psql -tAq finops -c "select to_regclass('finops.costs') is not null")"
  if [[ "$loaded" == "t" && "${1:-}" != "force" ]]; then
    log "synthetic bill already loaded (scripts/local/finops-load.sh reloads it)"
    return 0
  fi
  require_cmd node pnpm
  log "generating the synthetic bill"
  (cd "$REPO_ROOT" && pnpm install --frozen-lockfile >/dev/null && pnpm exec tsc -b agents/technology/finops-cost-sentinel)
  out="$(mktemp -d)"
  node "${REPO_ROOT}/agents/technology/finops-cost-sentinel/dist/data/cli.js" "$out" "${FINOPS_SEED:-1117}" >/dev/null
  log "loading the synthetic bill (seed ${FINOPS_SEED:-1117}) into database finops"
  kubectl -n "$NS" exec -i "$primary" -c postgres -- psql -q -v ON_ERROR_STOP=1 -d finops >/dev/null < "${out}/seed.sql"
  rm -rf "$out"
  log "synthetic bill: $(kubectl -n "$NS" exec "$primary" -c postgres -- psql -tAq finops -c \
    "select count(*) || ' cost rows, ' || (select count(*) from finops.resources) || ' resources' from finops.costs")"
}

# Load the synthetic ERP (schema, grants and data) into database "erp". The seed SQL is generated
# into the docs MCP server image alongside the documents, so rows and documents always agree.
#   load_erp          load if the ERP has no tables yet
#   load_erp force    drop and reload (resets every resolution and outbox message)
# The demo-controls role's grants (the same as the seed's), applied to an ERP loaded before the role
# existed. Idempotent; skipped until CloudNativePG has created the role.
grant_erp_demo() {
  kubectl -n "$NS" exec -i "$1" -c postgres -- psql -q -v ON_ERROR_STOP=1 -d erp >/dev/null <<'SQL'
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'erp_demo') THEN
    GRANT USAGE ON SCHEMA erp TO erp_demo;
    GRANT SELECT ON ALL TABLES IN SCHEMA erp TO erp_demo;
    GRANT UPDATE (status) ON erp.invoices, erp.exceptions TO erp_demo;
    GRANT INSERT ON erp.exceptions TO erp_demo;
    -- Sample runs once reset one invoice by deleting what earlier runs posted; they now take the next demo-pool invoice.
    REVOKE DELETE ON erp.resolutions, erp.outbox FROM erp_demo;
  END IF;
END $$;
SQL
}

load_erp() {
  local primary loaded
  kubectl -n "$NS" wait database.postgresql.cnpg.io/erp --for=jsonpath='{.status.applied}'=true --timeout=5m >/dev/null \
    || die "database erp not created: kubectl -n $NS describe database erp"
  kubectl -n "$NS" rollout status deployment/mcp-docs --timeout=3m >/dev/null \
    || die "mcp-docs not ready: kubectl -n $NS logs deploy/mcp-docs"
  primary="$(kubectl -n "$NS" get cluster.postgresql.cnpg.io/agents-pg -o jsonpath='{.status.currentPrimary}')"
  loaded="$(kubectl -n "$NS" exec "$primary" -c postgres -- psql -tAq erp -c "select to_regclass('erp.invoices') is not null")"
  if [[ "$loaded" == "t" && "${1:-}" != "force" ]]; then
    log "synthetic ERP already loaded (scripts/local/erp-load.sh reloads it)"
    grant_erp_demo "$primary"
    # The demo-pool invoices (sample runs), for an ERP loaded before the pool existed. Idempotent.
    MSYS_NO_PATHCONV=1 kubectl -n "$NS" exec deploy/mcp-docs -c docs -- cat /seed/demo-pool.sql       | kubectl -n "$NS" exec -i "$primary" -c postgres -- psql -q -v ON_ERROR_STOP=1 -d erp >/dev/null
    return 0
  fi
  log "loading the synthetic ERP into database erp"
  # MSYS_NO_PATHCONV: stops Git Bash on Windows from rewriting the in-container path.
  MSYS_NO_PATHCONV=1 kubectl -n "$NS" exec deploy/mcp-docs -c docs -- cat /seed/seed.sql \
    | kubectl -n "$NS" exec -i "$primary" -c postgres -- psql -q -v ON_ERROR_STOP=1 -d erp >/dev/null
  log "synthetic ERP: $(kubectl -n "$NS" exec "$primary" -c postgres -- psql -tAq erp -c \
    "select count(*) || ' invoices, ' || (select count(*) from erp.exceptions where status = 'open') || ' open exceptions' from erp.invoices")"
}

# The CVE Remediator's test sandbox (platform/sandbox, namespace sandbox), applied before the overlay:
#   ensure_sandbox <overlay dir>
# 1. The namespace, then Secret sandbox-egress-auth (key password): the egress proxy's basic-auth
#    password for user "sandbox", random hex, generated once and kept across runs. Only the proxy
#    and the prepare container of a sandbox Job read it. Never printed; passed to kubectl on stdin.
# 2. platform/sandbox: the default ServiceAccount (patched once Kubernetes has created it), quota,
#    RBAC for mcp-sandbox-runner, the egress proxy, network policies.
# 3. The proxy Service's ClusterIP into <overlay>/sandbox.env (SANDBOX_EGRESS_IP), which the overlay
#    sets on mcp-sandbox-runner. Read rather than fixed in the Service: see platform/sandbox/egress-proxy.yaml.
SANDBOX_NS=sandbox

sandbox_password() {
  # 32 random bytes as hex. od rather than openssl, which Git Bash on Windows may not have.
  od -An -N32 -tx1 /dev/urandom | tr -d ' \n'
}

ensure_sandbox() {
  local overlay="$1" pw out i
  kubectl apply -f "${REPO_ROOT}/platform/sandbox/namespace.yaml" >/dev/null
  # Kubernetes creates ServiceAccount "default" itself in a new namespace. Wait for it, so the
  # kustomization below patches it (platform/sandbox/serviceaccount.yaml) rather than racing the
  # controller to create it and failing with AlreadyExists on a fresh cluster.
  for i in $(seq 1 30); do
    kubectl -n "$SANDBOX_NS" get serviceaccount default >/dev/null 2>&1 && break
    (( i == 30 )) && die "ServiceAccount default never appeared in namespace ${SANDBOX_NS}"
    sleep 1
  done
  # Generate a password only when the Secret is really absent: any other error (API down, no
  # permission) stops here rather than replacing a password the proxy and Jobs already use.
  if out="$(kubectl -n "$SANDBOX_NS" get secret sandbox-egress-auth -o name 2>&1)"; then
    log "sandbox egress proxy password already exists; keeping it"
  elif [[ "$out" == *NotFound* ]]; then
    pw="$(sandbox_password)"
    [[ "$pw" =~ ^[0-9a-f]{64}$ ]] || die "could not generate the sandbox egress proxy password"
    # A manifest on stdin (printf is a shell builtin, so the value is on no command line), created
    # rather than applied so no last-applied annotation repeats it.
    printf 'apiVersion: v1\nkind: Secret\nmetadata:\n  name: sandbox-egress-auth\n  namespace: %s\ntype: Opaque\nstringData:\n  password: "%s"\n' \
      "$SANDBOX_NS" "$pw" | kubectl create -f - >/dev/null
    unset pw
    log "created Secret sandbox-egress-auth in namespace ${SANDBOX_NS}"
  else
    die "could not read Secret sandbox-egress-auth in namespace ${SANDBOX_NS}: ${out}"
  fi
  kubectl apply -k "${REPO_ROOT}/platform/sandbox"
  write_sandbox_env "$overlay"
  [[ -n "$(sandbox_egress_ip)" ]] || die "Service sandbox-egress has no ClusterIP: kubectl -n ${SANDBOX_NS} get svc sandbox-egress"
  kubectl -n "$SANDBOX_NS" rollout status deployment/sandbox-egress --timeout=3m >/dev/null \
    || warn "sandbox-egress not ready yet: kubectl -n ${SANDBOX_NS} logs deploy/sandbox-egress"
}

sandbox_egress_ip() {
  kubectl -n "$SANDBOX_NS" get service sandbox-egress -o jsonpath='{.spec.clusterIP}' 2>/dev/null || true
}

# write_sandbox_env <overlay dir>: SANDBOX_EGRESS_IP from the live Service (empty before the first
# apply, which only a diff sees).
write_sandbox_env() {
  local ip
  ip="$(sandbox_egress_ip)"
  [[ -z "$ip" || "$ip" =~ ^[0-9a-fA-F.:]+$ ]] || die "unexpected ClusterIP for sandbox-egress: ${ip}"
  printf 'SANDBOX_EGRESS_IP=%s\n' "$ip" > "${1}/sandbox.env"
  log "wrote ${1#"$REPO_ROOT"/}/sandbox.env (SANDBOX_EGRESS_IP=${ip:-unset until the first apply})"
}

# The fleet repo token for the github MCP server (Secret mcp-github-token, key token) and the repo it is
# pinned to (ConfigMap mcp-github-settings, GITHUB_REPO). Only when both are set; otherwise a warning and
# nothing is created, so the rest of the platform still applies (mcp-github then waits for them).
#   ensure_github_token env  -> FLEET_GITHUB_TOKEN from .env (k3d)
#   ensure_github_token gsm  -> Secret Manager fleet-github-token (GKE), else FLEET_GITHUB_TOKEN from .env
# The token goes to kubectl on stdin (printf is a builtin), never on a command line, and is never printed.
ensure_github_token() {
  local from="$1" token="" repo="${FLEET_GITHUB_REPO:-}" where=".env FLEET_GITHUB_TOKEN"
  if [[ "$from" == gsm ]]; then
    where="Secret Manager fleet-github-token or .env FLEET_GITHUB_TOKEN"
    token="$(gcloud secrets versions access latest --project "$PROJECT_ID" --secret fleet-github-token 2>/dev/null || true)"
  fi
  [[ -n "$token" ]] || token="${FLEET_GITHUB_TOKEN:-}"
  if [[ -z "$token" ]]; then
    warn "no fleet repo token (${where}): skipping Secret mcp-github-token; mcp-github will not start until it exists"
    return 0
  fi
  if [[ ! "$repo" =~ ^[A-Za-z0-9][A-Za-z0-9-]{0,38}/[A-Za-z0-9._-]{1,100}$ ]]; then
    warn "FLEET_GITHUB_REPO is not set to owner/name in .env: skipping mcp-github-token and mcp-github-settings"
    unset token
    return 0
  fi
  local previous
  previous="$(kubectl -n "$NS" get configmap mcp-github-settings -o jsonpath='{.data.GITHUB_REPO}' 2>/dev/null || true)"
  kubectl -n "$NS" create configmap mcp-github-settings --from-literal="GITHUB_REPO=${repo}" \
    --dry-run=client -o yaml | kubectl apply -f - >/dev/null
  # The worker reads the repo (FLEET_GITHUB_REPO) from this ConfigMap at start: restart it if it changed.
  if [[ "$previous" != "$repo" ]] && kubectl -n "$NS" get deployment/worker >/dev/null 2>&1; then
    kubectl -n "$NS" rollout restart deployment/worker >/dev/null 2>&1 || true
  fi
  printf '%s' "$token" | kubectl -n "$NS" create secret generic mcp-github-token --from-file=token=/dev/stdin \
    --dry-run=client -o yaml | kubectl apply -f - >/dev/null
  unset token
  log "github MCP server pinned to ${repo}; Secret mcp-github-token in place"
}

# The CVE Remediator's daily fleet sweep: Temporal Schedule cve-fleet-sweep, 06:17 UTC, starting workflow
# fleetSweep on task queue cve-remediator with input {} (workflow ids cve-fleet-sweep-<time>). A sweep still
# running when the next is due makes that one skip. Created, or updated if it exists, with the Temporal CLI
# in the Temporal pod. Skipped with a warning without FLEET_GITHUB_REPO or Secret mcp-github-token, so
# the sweep never fires against nothing. Run after Temporal is ready.
# ensure_temporal_retention: keep closed workflow runs for TEMPORAL_RETENTION (default 720h, 30 days)
# in the `default` namespace. The dev server's own default is short (as little as a day), and the
# CVE Remediator's sweep reads a case's last closed run to skip one that ended blocked or rejected at
# the same commit: with a short retention, the run is purged and the case is tried again. Runs on
# every apply, since a dev server restart may register the namespace again with its default. Reads
# the value back so the log shows what Temporal actually holds. Temporal's history lives on the
# temporal-0 volume, so it lasts as long as the cluster, not across k3d-down or gke down.
ensure_temporal_retention() {
  local want="${TEMPORAL_RETENTION:-720h}" t=(kubectl -n "$NS" exec temporal-0 -- temporal) got
  if ! "${t[@]}" operator namespace update --namespace default --retention "$want" >/dev/null 2>&1; then
    warn "could not set Temporal retention to $want: kubectl -n $NS exec temporal-0 -- temporal operator namespace update --namespace default --retention $want"
    return 0
  fi
  got="$("${t[@]}" operator namespace describe --namespace default -o json 2>/dev/null \
    | jq -r '.config.workflowExecutionRetentionTtl // empty' 2>/dev/null || true)"
  if [[ -n "$got" ]]; then
    log "Temporal keeps closed runs in namespace default for ${got} (wanted ${want})"
  else
    warn "set Temporal retention to $want but could not read it back: kubectl -n $NS exec temporal-0 -- temporal operator namespace describe --namespace default"
  fi
}

ensure_cve_sweep_schedule() {
  if [[ -z "${FLEET_GITHUB_REPO:-}" ]] || ! kubectl -n "$NS" get secret mcp-github-token >/dev/null 2>&1; then
    warn "cve-fleet-sweep schedule skipped: needs FLEET_GITHUB_REPO in .env and Secret mcp-github-token (apply again once set)"
    return 0
  fi
  local flags=(--schedule-id cve-fleet-sweep --cron "17 6 * * *" --overlap-policy Skip
    --workflow-id cve-fleet-sweep --type fleetSweep --task-queue cve-remediator --input '{}')
  local t=(kubectl -n "$NS" exec temporal-0 -- temporal)
  # update replaces the whole definition (so it also resets any pause or edits made in the UI).
  if "${t[@]}" schedule describe --schedule-id cve-fleet-sweep >/dev/null 2>&1; then
    "${t[@]}" schedule update "${flags[@]}" >/dev/null \
      && log "Temporal Schedule cve-fleet-sweep updated (daily 06:17 UTC)" \
      || warn "could not update Schedule cve-fleet-sweep: kubectl -n $NS exec temporal-0 -- temporal schedule describe --schedule-id cve-fleet-sweep"
  else
    "${t[@]}" schedule create "${flags[@]}" >/dev/null \
      && log "Temporal Schedule cve-fleet-sweep created (daily 06:17 UTC)" \
      || warn "could not create Schedule cve-fleet-sweep: is Temporal ready? (kubectl -n $NS get pod temporal-0)"
  fi
}

# set_docs_image <image>: point deploy/mcp-docs at another image and wait until every mcp-docs pod,
# terminating ones included, runs it. `rollout status` returns while the old pod is still shutting
# down, and load_erp reads the seed with `kubectl exec deploy/mcp-docs`, which can pick the old pod:
# that would load one seed's rows behind another seed's documents.
set_docs_image() {
  local image="$1" images
  kubectl -n "$NS" set image deploy/mcp-docs "docs=${image}" >/dev/null
  kubectl -n "$NS" rollout status deploy/mcp-docs --timeout=3m >/dev/null || die "mcp-docs not ready: kubectl -n $NS logs deploy/mcp-docs"
  for _ in $(seq 1 120); do
    images="$(kubectl -n "$NS" get pods -l app.kubernetes.io/name=mcp-docs -o jsonpath='{range .items[*]}{.spec.containers[?(@.name=="docs")].image}{"\n"}{end}')"
    [[ -n "$images" && -z "$(grep -vxF "$image" <<<"$images")" ]] && return 0
    sleep "${SET_DOCS_IMAGE_POLL:-1}"
  done
  die "an old mcp-docs pod is still running after 2 minutes: kubectl -n $NS get pods -l app.kubernetes.io/name=mcp-docs"
}

# The MCP server Deployments apply-k8s.sh waits for. Adding a server: add it here.
MCP_DEPLOYMENTS=(
  mcp-erp-read
  mcp-erp-write
  mcp-finops-read
  mcp-finops-write
  mcp-docs
  mcp-match-engine
  mcp-osv
  mcp-github
  mcp-sandbox-runner
  # create-agent: mcp-wait
)

# Wait for the MCP servers.
wait_for_mcp() {
  local d list
  for d in "${MCP_DEPLOYMENTS[@]}"; do
    if [[ "$d" == mcp-github ]] && ! kubectl -n "$NS" get secret mcp-github-token >/dev/null 2>&1; then
      warn "mcp-github skipped: Secret mcp-github-token does not exist (set FLEET_GITHUB_TOKEN and FLEET_GITHUB_REPO in .env and apply again)"
      continue
    fi
    kubectl -n "$NS" rollout status "deployment/$d" --timeout=3m >/dev/null \
      || warn "$d not ready yet: kubectl -n $NS logs deploy/$d"
  done
  printf -v list '%s, ' "${MCP_DEPLOYMENTS[@]}"
  log "MCP servers ready: ${list%, } (check: scripts/local/mcp-verify.sh, scripts/local/sandbox-verify.sh)"
}

# The portal API's LiteLLM key (Secret litellm-portal-key, PORTAL_LITELLM_KEY): a user with the
# proxy_admin_viewer role, so it can read every key's spend and budget, with a $0 budget so it can
# never spend. Kept while LiteLLM still knows it. Value never printed.
ensure_litellm_portal_key() {
  local existing=""
  if kubectl -n "$NS" get secret litellm-portal-key >/dev/null 2>&1; then
    existing="$(kubectl -n "$NS" get secret litellm-portal-key -o go-template='{{index .data "PORTAL_LITELLM_KEY" | base64decode}}')"
  fi
  kubectl -n "$NS" exec -i deploy/litellm -c litellm -- env "USER_EXISTS=$(litellm_user_exists portal-api)" python -c '
import json, os, sys, urllib.request, urllib.error
existing = sys.stdin.read().strip()
h = {"Authorization": "Bearer " + os.environ["LITELLM_MASTER_KEY"], "Content-Type": "application/json"}
def call(path, body=None):
    r = urllib.request.Request("http://localhost:4000" + path, headers=h, data=None if body is None else json.dumps(body).encode())
    with urllib.request.urlopen(r, timeout=60) as resp:
        return json.load(resp)
if existing:
    try:
        call("/key/info?key=" + existing)
        print(existing)
        sys.exit(0)
    except urllib.error.HTTPError:
        pass
if os.environ["USER_EXISTS"] != "t":
    call("/user/new", {"user_id": "portal-api", "user_role": "proxy_admin_viewer", "auto_create_key": False})
try:
    call("/key/delete", {"key_aliases": ["portal-api"]})
except urllib.error.HTTPError:
    pass
print(call("/key/generate", {"user_id": "portal-api", "key_alias": "portal-api", "max_budget": 0, "metadata": {"purpose": "portal read-only"}})["key"])
' <<<"$existing" \
    | sed 's/^/PORTAL_LITELLM_KEY=/' \
    | kubectl -n "$NS" create secret generic litellm-portal-key --from-env-file=/dev/stdin --dry-run=client -o yaml \
    | kubectl apply -f - >/dev/null
  # The API reads the key from its environment at start, so restart it when the key is new.
  local current
  current="$(kubectl -n "$NS" get secret litellm-portal-key -o go-template='{{index .data "PORTAL_LITELLM_KEY" | base64decode}}')"
  if [[ "$current" != "$existing" ]] && kubectl -n "$NS" get deployment api >/dev/null 2>&1; then
    kubectl -n "$NS" rollout restart deployment/api >/dev/null
    log "LiteLLM portal key in place (viewer role, no spend); restarted the portal API to pick it up"
  else
    log "LiteLLM portal key in place (viewer role, no spend)"
  fi
}
