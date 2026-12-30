# Constraints

The standing quality bar. Don't lower it to make a change pass; changing it takes its own reviewed PR.

## Tooling

- TypeScript: `tsc -b` and Vitest, with `pnpm`. Biome is the standard for lint and format, but is not set up yet.
- Python: Ruff and `uv` are the standard, but are not set up yet; the LiteLLM tests run with `unittest` in the pinned image.
- Infrastructure: `terraform fmt` and `validate`, `kustomize build` with `kubeconform -strict`, `shellcheck -x --severity=warning` (all in CI).
- Versions are pinned exactly: packages, container images, and GitHub Actions by commit SHA.

## Code

- Don't silence lint, type or test failures (no skipped tests, `@ts-ignore` or blanket disables). Fix the cause.
- Inline comments are at most 2 lines and only explain a non-obvious why. Rationale and tradeoffs go in `docs/` or an ADR.

## Security

- No secrets in the repo, in logs or in test fixtures. Gitleaks runs pre-commit and in CI.
- Every model call goes through the LiteLLM gateway.

## Before merge

- `pnpm test` and CI pass.
- The pre-merge gate has run; a `NEEDS_REVIEW` verdict gets a review before merge.
- Changes to agents, prompts or guardrails say whether evals ran (ADR-0009).
