# GitHub Actions → Google Cloud without stored keys (Workload Identity Federation).
# Only workflows in var.github_repository, running on var.github_branch, can impersonate the
# github-ci account.
# Skipped when github_repository is empty.
#
# Note: deleted identity pools are kept for 30 days, so after a destroy the same pool ID
# can't be recreated until then.

locals {
  ci_enabled = var.github_repository != ""
}

resource "google_iam_workload_identity_pool" "github" {
  count                     = local.ci_enabled ? 1 : 0
  project                   = var.project_id
  workload_identity_pool_id = "github"
  display_name              = "GitHub Actions"

  depends_on = [google_project_service.apis]
}

resource "google_iam_workload_identity_pool_provider" "github" {
  count                              = local.ci_enabled ? 1 : 0
  project                            = var.project_id
  workload_identity_pool_id          = google_iam_workload_identity_pool.github[0].workload_identity_pool_id
  workload_identity_pool_provider_id = "github-oidc"
  display_name                       = "GitHub OIDC"

  attribute_mapping = {
    "google.subject"         = "assertion.sub"
    "attribute.repository"   = "assertion.repository"
    "attribute.ref"          = "assertion.ref"
    "attribute.workflow_ref" = "assertion.workflow_ref" # e.g. owner/repo/.github/workflows/x.yml@refs/heads/main
  }
  # Only workflows running on the default branch: a workflow on any other branch or on a pull
  # request gets no Google credentials, so it cannot push images.
  attribute_condition = "assertion.repository == \"${var.github_repository}\" && assertion.ref == \"refs/heads/${var.github_branch}\""

  oidc {
    issuer_uri = "https://token.actions.githubusercontent.com"
  }
}

resource "google_service_account" "github_ci" {
  count        = local.ci_enabled ? 1 : 0
  project      = var.project_id
  account_id   = "github-ci"
  display_name = "GitHub Actions CI"

  depends_on = [google_project_service.apis]
}

resource "google_service_account_iam_member" "github_ci_federation" {
  count              = local.ci_enabled ? 1 : 0
  service_account_id = google_service_account.github_ci[0].name
  role               = "roles/iam.workloadIdentityUser"
  member             = "principalSet://iam.googleapis.com/${google_iam_workload_identity_pool.github[0].name}/attribute.repository/${var.github_repository}"
}

resource "google_artifact_registry_repository_iam_member" "github_ci_push" {
  count      = local.ci_enabled ? 1 : 0
  project    = var.project_id
  location   = google_artifact_registry_repository.images.location
  repository = google_artifact_registry_repository.images.name
  role       = "roles/artifactregistry.writer"
  member     = "serviceAccount:${google_service_account.github_ci[0].email}"
}

# Weekly evals (.github/workflows/evals-weekly.yml) run the platform on k3d inside the runner.
# Its LiteLLM pod calls Vertex AI as wl-litellm, the account LiteLLM uses on GKE, so LiteLLM
# stays the only identity that can call a model and CI gets no model role of its own. Only that
# one workflow file, on the default branch, may impersonate it; other workflows still get only
# github-ci.
resource "google_service_account_iam_member" "evals_litellm_federation" {
  count              = local.ci_enabled ? 1 : 0
  service_account_id = google_service_account.workload["litellm"].name
  role               = "roles/iam.workloadIdentityUser"
  member             = "principalSet://iam.googleapis.com/${google_iam_workload_identity_pool.github[0].name}/attribute.workflow_ref/${var.github_repository}/.github/workflows/evals-weekly.yml@refs/heads/${var.github_branch}"
}
