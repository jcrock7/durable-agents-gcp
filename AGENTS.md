# AGENTS.md

A reference architecture for durable AI agents on Google Cloud (Temporal, LiteLLM on Vertex AI, GKE, Terraform). The repo is public: never commit secrets. `CLAUDE.md` describes the layout, testing and ADR process and applies to every agent; read it too (Claude Code loads it and imports this file).

## Commands

Node 24 and pnpm 12 (`package.json`).

| Purpose | Command |
|---|---|
| Install | `pnpm install` |
| Typecheck and build | `pnpm build` |
| Test (builds first, no cluster needed) | `pnpm test` |
| One test file | `pnpm build && pnpm exec vitest run <path>` |
| Pre-merge gate | `bash .agents/skills/pre-merge-gate/scripts/gate.sh` |

There are no `check`, `lint`, `typecheck` or `verify:fast` scripts; don't assume them.

LiteLLM Python tests (needs Docker; run when `platform/services/litellm/` changes):

```bash
docker run --rm -v "$PWD/platform/services/litellm:/svc" -w /svc --entrypoint python \
  ghcr.io/berriai/litellm-non_root:v1.106.6 -m unittest discover -s tests -v
```

## Conventions

- TypeScript, ESM, one pnpm monorepo (ADR-0001). Python only where it clearly wins.
- Pin versions exactly.
- The quality bar is in `CONSTRAINTS.md`.

## Protected paths

Never modify; changes reach `main` only through a PR the owner merges:

- `CLAUDE.md`, `AGENTS.md`, `.gate.conf`, `factory.yml`
- `.github/`, `.claude/`, `.mcp.json`, `docs/factory/templates/`

Change only when the task is about them, and never run them (they change real cloud infrastructure and cost money):

- `platform/`, `scripts/gcp/`, `scripts/gke/`

Never read or commit: `.env*` (except `.env.example`), `*.tfstate`, `*.tfvars`, kubeconfigs, key files.

## Cloud builder handoff
When asked to build an approved plan (Antigravity Remote Agents or Codex Cloud):
1. Work on the named feature branch, never `main`. Read the plan in `docs/superpowers/plans/`.
2. Implement tasks in order with their tests. Do not edit protected paths listed above.
3. Follow `.agents/skills/pre-merge-gate/SKILL.md` (it runs `bash .agents/skills/pre-merge-gate/scripts/gate.sh`) and put its 6-line verdict in the PR body.
4. Open a draft PR. `NEEDS_REVIEW` -> request `@claude` (or `@codex review` if Claude quota is out).
