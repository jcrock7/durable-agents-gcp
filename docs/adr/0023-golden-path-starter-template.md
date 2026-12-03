# ADR-0023: Golden path — one starter template and `pnpm create-agent`

- **Status:** Accepted — amends [ADR-0016](0016-repository-structure.md) (adds a top-level `templates/` folder)
- **Date:** 2026-12-01

## Context

Adding an agent meant copying an existing one and hand-editing about fifteen places: the worker, the root `tsconfig.json`, the API registry, the portal's Live Run graphs and case sheets, the LiteLLM budget list, the MCP kustomization, both overlays and both apply scripts. Nothing checked that this path still worked, so it drifted whenever an agent landed.

The repo is a portfolio piece for DevEx and platform roles. The golden path should show that the platform makes the right way the easy way. The owner's direction was one template that captures the key patterns, not a choice of pattern templates.

## Decision

Keep one live starter agent as real, compiled, tested workspace packages, and let `pnpm create-agent <name> [--industry] [--title] [--dry-run]` copy and rename it.

- `templates/agent` (`@agents/starter`) and `templates/mcp-server` (`@agents/mcp-starter`) are built and tested by every `pnpm test`. The worker does not register the starter, so it never runs on a cluster.
- The starter teaches the safe loop: read, propose with the model, route by a rule in code, review gate, write only by the workflow after the gate.
- The generator (`packages/create-agent`) copies the templates, replaces the `starter` token in its five spellings (kebab, camel, Pascal, SCREAMING, Title), and inserts lines above `create-agent: <slot>` markers in the files it wires. It computes everything in memory and runs every check, markers included, before any write, so a failed check writes nothing. (The writes themselves are not transactional: an I/O error partway through can leave some files written.)
- A generator test scaffolds an agent into a copy of the repo, checks no `starter` remains, then compiles it and runs its workflow test. It runs inside `pnpm test`, so no change to `.github/` was needed.

Choices made while building, beyond the design spec:

- **Planned agents.** A planned agent can be a folder holding only `business-case.md` and `README.md`, and a "Coming soon" registry entry (`built: false`). The generator builds it in place: it keeps the files and the entry's name, purpose, pattern, blurb, avatar and vocabulary, and sets `built: true`. A folder with any other file, or a name that is already a built registry id, is refused. A planned folder in another industry is refused with the `--industry` to use.
- **Names that would not compile are refused.** Beyond folders, registry ids, task queues and case prefixes, the generator refuses a name whose `@agents/<name>` or `@agents/mcp-<name>` is already a workspace package, and a name whose generated identifiers (for example `<name>Config`, `<Name>Case`) already appear in a file it wires.
- **Reason codes the portal can label.** The route records `over_amount`, `category_<category>` and `proposed_rejection`. The generated registry entry labels each in a `reasons` map and lists `approval.alwaysFor` as the `category_<category>` codes, which is how the API matches "always needs a person". The workflow sets `state.reviewer`, which the API reads as the approver.
- **Evals stay out of the portal.** Eval workflow ids start with `eval-`, not the case prefix, as in the invoice and research suites. The held-out set's `heldOutSince` is set to the scaffold date.
- **Case sheet location.** The spec put the starter's sheet in `templates/web/starter.tsx`. It lives at `apps/web/src/domain/starter.tsx` instead. It is real portal code, so the web build and type-check cover it without extra config, and the generator copies it to `apps/web/src/domain/<name>.tsx`.
- **Tool calls are recorded.** The starter keeps `state.toolCalls` like the invoice agent, and its sheet shows the audit trail (ADR-0020: each tool call is logged).
- **A guardrail block ends the case as `blocked`.** `CaseState.status` and `CaseResult.status` gain a `blocked` value; nothing is written.
- **Invalid input fails with `InvalidInput`**, the name every agent here uses.
- **Schema-invalid model output is retried**, as in the invoice and CVE agents. A retry can produce valid output, and Temporal owns retries.
- **Each agent gets its own avatar copy** (`<name>.svg`), so no generated file points at the starter's and no leftover `starter` remains. The developer swaps it.
- **Repo-relative paths are rewritten.** The template sits at depth 2 (`templates/agent`) and a generated agent at depth 3 (`agents/<industry>/<name>`), so the generator adds one `../` level to repo-relative paths in the copied files.
- **The agent defines its own `Item` schema.** `@agents/mcp-starter` is a dev dependency of the agent (tests and evals only), because the agent reaches its tools only through MCP.
- **Evals run from one generic script**, `scripts/local/agent-evals.sh <agent-dir> [tuned|heldout|all]`, not one generated per agent.
- **A new agent's weekly eval suite is added by the owner.** `.github/workflows/evals-weekly.yml` is a control path; `docs/golden-path.md` gives the lines.

### Changes from the DevEx spec (2026-11-21, component 3)

| DevEx spec | This decision | Why |
|---|---|---|
| `--pattern <exception\|research\|remediation>` | No pattern flag; one template | Owner's direction; ADR-0019 has five patterns, not three |
| Always `agents/general/<name>/` | `--industry`, default `general` | ADR-0016 groups agents by industry |
| Template in `templates/agent/` | Same, plus `templates/mcp-server/`; the case sheet is `apps/web/src/domain/starter.tsx` | Tools are MCP servers (ADR-0020); the portal needs a case sheet |
| `catalog-info.yaml` and an ADR stub | Neither; a `business-case.md` stub instead | Backstage is undecided (#57); ADRs record decisions |
| CI scaffolds into a temp dir | A test inside `pnpm test` does | Same protection, no `.github/` change |

## Alternatives considered

| Option | Why not (for now) |
|---|---|
| Placeholder files (Plop or Handlebars `{{name}}`) | The template never compiles itself. Only a scaffold-and-build test would catch breakage, later and slower |
| Copy the Invoice Exception Resolver and strip it | Every agent starts with invoice code to delete, and invoice changes break the generator |
| One template per pattern (`--pattern`) | More to maintain; agents for patterns 3 to 5 can start from this template and add their specifics |
| A template that lives only in docs | It rots; nothing proves it works |

## Consequences

- **Positive:** A new agent passes `pnpm test` and runs on k3d with no hand edits. The template cannot quietly break, because `pnpm test` builds and tests it. The starter is the reference for how an agent is built here.
- **Negative / risks:** The generator depends on marker comments in about a dozen files; removing one makes the generator refuse. The template and the generator must change together. A new top-level folder (`templates/`) is added, and `CLAUDE.md`'s Layout section needs a line for it (an owner edit). The starter's `record_decision` state is in memory only.
- **Revisit when:** Backstage is decided (#57), when an agent for pattern 3, 4 or 5 shows the single template is too narrow, or when the marker list grows enough to need a different wiring approach.
