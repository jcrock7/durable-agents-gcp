# Plan audit: 29 Nov 2026

A check of the plan (README roadmap, ADRs, issues and open pull requests) against what is in the code on `main` at `4b785b4`. **Live status is on [GitHub issues](https://github.com/jcrock7/durable-agents-gcp/issues).** This file is a dated snapshot; the next audit gets a new file next to it.

Method: read the README roadmap, `agents/` READMEs, ADRs 0008, 0009, 0018 and 0019, the RUNBOOK and SETUP guides, `.github/workflows/`, the Terraform for CI federation, and every open issue and pull request. The live GCP project was **not** inspected (no credentials in the audit session), so "on GKE" below means what the scripts do, not what is running.

## Done

| Area | Evidence |
|---|---|
| Architecture, 21 ADRs, architecture brief | `docs/adr/`, `docs/architecture.html` |
| Local toolchain and k3d | `scripts/local/` |
| Secret scanning, pre-commit and CI | `.github/workflows/secret-scan.yml`, gitleaks hooks |
| Cost guardrails | `platform/cost-guardrails/`, `scripts/gcp/cost-guardrails.sh` |
| Foundation and cluster Terraform | `platform/foundation/terraform`, `platform/cluster/terraform` |
| Kubernetes platform layer and services | `platform/k8s`, `platform/services` (Postgres, Temporal, LiteLLM with guardrail) |
| GKE session scripts | `scripts/gke/` up, apply, down and orphan check; teardown fixes in #14–#16 show sessions have been run |
| Research Analyst agent | `agents/general/research-summarize` |
| Invoice Exception Resolver | `agents/general/invoice-exception-resolver`; every business-case target met on k3d ([results](../../agents/general/invoice-exception-resolver/evals/RESULTS.md)) |
| Agent portal | `apps/api`, `apps/web`; review passes in #19, #23, #24; issue #18 closed as complete |

## Gaps found

1. **No CI beyond secret scanning.** Nothing runs `pnpm test`, renders the overlays or validates Terraform on pull requests. ADR-0009 called for evals on every pull request; that never ran.
2. **No OpenTelemetry code.** ADR-0008 is accepted, and the brief promises one trace per run, but nothing in `apps/`, `packages/` or `agents/` is instrumented. Verification scenario 5 cannot pass.
3. **Verification scenarios are not scripted.** All five are described in the brief; none has a script. Scenarios 1–4 are possible today (the `demo-controls` component already grants the pod-delete role).
4. **No recorded GKE run of the full app.** RUNBOOK §3.2 still described a placeholder page, and actual cost per session is a `TODO` in SETUP §11.3.
5. **Docs behind the code.** The README called the project "early build"; three READMEs and SETUP listed the invoice agent as "designed, next to build"; ADR-0019 was still "Proposed". Corrected in #27.
6. **Open pull requests going stale.** #10 (DevEx design), #20 (software factory), #21 (dev-env scripts) and #22 (platform-engineering agents) have been open since 21–22 Nov and are behind `main`. *Update, later on 29 Nov: all four have since merged.*

## Decisions taken in this audit

- **CI runs deterministic checks only on every pull request; the promptfoo eval suite runs once a week** (and on demand) to keep model cost low. This amends ADR-0009. Tracked in #30.
- **GitHub issues are the hub for project status.** Each piece of work in progress has an issue labelled `in progress`; the README roadmap links to them.

## In progress

| Work | Issue | Where |
|---|---|---|
| CI: deterministic checks on every PR, evals weekly | [#30](https://github.com/jcrock7/durable-agents-gcp/issues/30) (part of #8 step 1) | This audit's follow-up |
| OpenTelemetry tracing end to end | [#31](https://github.com/jcrock7/durable-agents-gcp/issues/31) (part of #8 step 5) | This audit's follow-up |
| Verification scenarios scripted | [#26](https://github.com/jcrock7/durable-agents-gcp/issues/26) | This audit's follow-up; scenario 5 waits for #31 |
| Docs catch-up and this audit | [#27](https://github.com/jcrock7/durable-agents-gcp/issues/27) | This pull request |
| CVE Remediator | [#28](https://github.com/jcrock7/durable-agents-gcp/issues/28) | Separate session; design in PR #25 |
| FinOps Cost Sentinel | [#29](https://github.com/jcrock7/durable-agents-gcp/issues/29) | Separate session |

## Next, in order

1. Land CI (#30) first, so the CVE and FinOps pull requests are checked before they merge.
2. Tracing (#31), then the scenario scripts (#26).
3. A full GKE session with the portal and the invoice agent: run the scenarios there, record cost per session in SETUP §11.3.
4. Audit Evidence Collector, once the CVE Remediator's GitHub MCP server exists (it reuses it). Then Incident Commander, last, since it needs the most new infrastructure.
5. The rest of #8: golden path, PR preview environments, GitOps, guardrails, developer portal, inner loop.
6. ~~Triage the stale pull requests (#10, #20, #21, #22).~~ Done: all four merged on 29 Nov.

## Risks to watch

- **Merge conflicts between the two agent sessions.** Both will edit `apps/worker/src/agents.ts`, `apps/worker/package.json`, the root `tsconfig.json` references, `AGENT_BUDGETS_USD` in `scripts/lib/k8s.sh`, `platform/mcp/kustomization.yaml`, the portal's agent registry and `pnpm-lock.yaml`. Merge them one after the other and rebase the second.
- **Agent order differs from ADR-0019.** FinOps (4) is being built before the Audit Evidence Collector (3). That is fine because FinOps doesn't depend on 3, but ADR-0019's build order should be noted as changed if 3 slips further.
- **Weekly evals need Vertex access from CI.** The CI service account can only push images today; the weekly run needs a narrowly scoped grant (see #30).
