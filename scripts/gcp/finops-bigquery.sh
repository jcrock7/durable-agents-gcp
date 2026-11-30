#!/usr/bin/env bash
# FinOps Cost Sentinel on our own bill (M6): create the finops dataset's views and checks over the
# Cloud Billing detailed export in BigQuery (platform/mcp/finops-read/bigquery/setup.sql), then
# grant mcp-finops-read's Kubernetes ServiceAccount read access to them through GKE Workload
# Identity Federation: BigQuery Data Viewer on the finops dataset only, and BigQuery Job User on
# the project to run queries. The agent only ever reads.
#
# Needs the detailed usage cost export turned on (Billing > Billing export > BigQuery export).
# Not yet run.
#
# Usage: FINOPS_EXPORT_TABLE=<project>.<dataset>.gcp_billing_export_resource_v1_<ACCOUNT> scripts/gcp/finops-bigquery.sh
#   PROJECT_ID (from .env) is where the finops dataset is created; the GKE cluster must be in it.
source "$(dirname "${BASH_SOURCE[0]}")/../lib/common.sh"

refuse_root
require_cmd gcloud bq
load_env
: "${PROJECT_ID:?set PROJECT_ID in .env}"
: "${FINOPS_EXPORT_TABLE:?set FINOPS_EXPORT_TABLE to the billing export table, project.dataset.table}"
[[ "$FINOPS_EXPORT_TABLE" =~ ^[a-z0-9-]+\.[A-Za-z0-9_]+\.gcp_billing_export_resource_v1_[A-Za-z0-9_]+$ ]] \
  || die "FINOPS_EXPORT_TABLE must be project.dataset.gcp_billing_export_resource_v1_<ACCOUNT> (the detailed export)"

LOCATION="${FINOPS_BQ_LOCATION:-US}"
SQL="${REPO_ROOT}/platform/mcp/finops-read/bigquery/setup.sql"

if ! bq --project_id="$PROJECT_ID" show --dataset "${PROJECT_ID}:finops" >/dev/null 2>&1; then
  log "creating dataset ${PROJECT_ID}:finops (${LOCATION})"
  bq --project_id="$PROJECT_ID" mk --dataset --location="$LOCATION" --description "FinOps Cost Sentinel: governed views over the billing export" "${PROJECT_ID}:finops"
fi

log "creating the views and checks over ${FINOPS_EXPORT_TABLE}"
sed -e "s/{{PROJECT}}/${PROJECT_ID}/g" -e "s/{{EXPORT_TABLE}}/${FINOPS_EXPORT_TABLE}/g" "$SQL" \
  | bq --project_id="$PROJECT_ID" query --use_legacy_sql=false --location="$LOCATION" >/dev/null

# Workload Identity Federation for GKE: grant the Kubernetes ServiceAccount's principal directly.
number="$(gcloud projects describe "$PROJECT_ID" --format='value(projectNumber)')"
principal="principal://iam.googleapis.com/projects/${number}/locations/global/workloadIdentityPools/${PROJECT_ID}.svc.id.goog/subject/ns/agents/sa/mcp-finops-read"
log "granting ${principal##*/subject/} read access to dataset finops"
bq --project_id="$PROJECT_ID" add-iam-policy-binding --member="$principal" --role=roles/bigquery.dataViewer "${PROJECT_ID}:finops" >/dev/null
gcloud projects add-iam-policy-binding "$PROJECT_ID" --member="$principal" --role=roles/bigquery.jobUser --condition=None >/dev/null

log "done: copy platform/mcp/finops-read/bigquery/finops-bigquery.env.example to finops-bigquery.env (FINOPS_BQ_PROJECT=${PROJECT_ID}),"
log "add the component to platform/k8s/overlays/gke/kustomization.yaml, then scripts/gke/apply-k8s.sh"
