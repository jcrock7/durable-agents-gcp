# ADR-0009: promptfoo for evals, run weekly in CI

- **Status:** Accepted — amended by [ADR-0016](0016-repository-structure.md) (evals live in `agents/<industry>/<name>/evals/`) and by the 2026-11-29 amendment below (weekly, not on every pull request)
- **Date:** 2026-11-17

## Context

Prompt and model changes can silently break agents. LLM behavior should be tested, not just eyeballed.

## Decision

Use **promptfoo** for evals:
- Test cases per agent, in each agent's folder (`agents/<industry>/<agent>/evals/`, see ADR-0016), with deterministic assertions (JSON schema, contains, tool called) plus model-graded checks where needed
- Red-team / prompt-injection suites to exercise the guardrails ([ADR-0006](0006-guardrails.md))
- Runs in **GitHub Actions** on pull requests through the LiteLLM gateway, with its own small budget key
- CI authenticates to GCP with **Workload Identity Federation** — no stored keys

## Alternatives considered

| Option | Why not (for now) |
|---|---|
| Langfuse / Phoenix evals | Tied to deferred observability tooling ([ADR-0008](0008-observability.md)) |
| DeepEval, Ragas | Python-centric; Ragas focuses on RAG metrics — can add for a RAG prototype |
| Vertex AI Gen AI evaluation service | Managed and GCP-native; good complement, less portable |
| Custom test harness | Reinvents reporting, caching and model-graded assertions |

## Consequences

- **Positive:** Visible quality gate in the repo; red-team results are recorded alongside the code.
- **Negative / risks:** Model-graded evals cost money and can be noisy — keep CI suites small, run full suites manually.
- **Revisit when:** Eval suites outgrow CI time or budget.

## Amendment (2026-11-29): weekly evals, deterministic checks on pull requests

**Change:** model-backed evals no longer gate each pull request. They run **once a week** (Mondays) and on demand. Every pull request runs **deterministic checks** instead: typecheck and unit tests (including the Temporal workflow tests with mocked activities), Kustomize render and schema validation, `terraform fmt` and `validate`, shellcheck, and the LiteLLM guardrail tests. These make no model calls and cost nothing.

**Held-out sets:** a suite should keep some labelled cases out of tuning, so its score shows whether a change generalises. The research agent's suite has a tuned and a held-out set from the start; its report never lists held-out misses. (PR #33 adds one for the Invoice Exception Resolver.)

**Why:** cost and noise. A full run of the Invoice Exception Resolver suite is 96 cases end to end (about $0.50 on Flash-Lite), and more agents are coming. A per-PR model run would cost more than the weekly one and flake on model variance, while most pull requests don't change prompts, skills or models.

**How it runs** (`.github/workflows/evals-weekly.yml`): the whole platform on k3d inside the runner, as on a workstation, then each agent's suite (`scripts/local/invoice-evals.sh`, `scripts/local/research-evals.sh`, `scripts/local/cve-evals.sh`). The CVE suite also needs the fleet repository and two tokens scoped to it (the agent's own, and an admin token for `fleet/reset.sh`); without them the scheduled run skips it with a warning. LiteLLM reaches Vertex AI as its own `wl-litellm` service account through Workload Identity Federation, so CI holds no key and gets no model role. Only that workflow file on `main` may impersonate the account (`platform/foundation/terraform/ci.tf`). A missed business-case target fails the run; the results are in the job summary and as an artifact.

**Consequences:** a prompt or model regression can reach `main` and be caught up to a week later. For a change to prompts, skills or model aliases, run the workflow on demand (or `scripts/local/invoice-evals.sh`) before merging. **Revisit when:** a cheap, small per-PR smoke suite becomes worth its cost, or PR preview environments with mock models exist ([#8](https://github.com/jcrock7/durable-agents-gcp/issues/8) step 3).
