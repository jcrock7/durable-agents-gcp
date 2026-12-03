# Golden path: `pnpm create-agent`, design

- **Date:** 2026-12-01
- **Issue:** #52 (part of #8, step 2)
- **Supersedes:** component 3 of `2026-11-21-devex-platform-design.md` where the two differ (see "Changes from the DevEx spec")
- **Related:** ADR-0016 (layout), ADR-0019 (pattern portfolio), ADR-0020 (MCP tools and skills), ADR-0021 (agent portal), ADR-0009 (evals)

## Intent and why

Adding an agent today means copying an existing one and hand-editing about fifteen places: the worker, the root `tsconfig.json`, the API registry, the portal's Live Run graphs and domain sheets, the LiteLLM budget list, the MCP kustomization, both overlays and both apply scripts (`agents/README.md`, "Adding an agent"). Nothing checks that path still works, so it drifts every time an agent lands.

The golden path makes one command produce a new agent that already **follows the repo's key patterns**, runs end to end on k3d, shows up in the portal, and passes `pnpm test` unchanged. The repo is a portfolio piece for DevEx and Platform Engineering roles. The golden path shows that the platform makes the right way the easy way.

The owner's direction (2026-12-01): **one template that captures the key patterns for other agents to follow**, not a choice of pattern templates. The template is the reference for "how an agent is built here".

## Goals

- `pnpm create-agent <name>` generates a working agent, its stub MCP server, all the wiring, a business-case stub and an eval suite. After `pnpm install && pnpm test` everything passes with no hand edits.
- The new agent runs on k3d with `scripts/local/apply-k8s.sh`, appears in the portal as a built agent, can start a sample case from its agent page, shows in Live Run, waits at the review gate, and finishes after approval.
- The template can't quietly break: it is a real, compiled workspace package whose tests run on every `pnpm test`, and a second test proves the generator's output compiles and passes.
- `docs/golden-path.md`: a five-minute tutorial and the paved-road rules.

## Non-goals

- Several pattern templates (`--pattern`). Agents for patterns 3–5 start from this template and add their specifics.
- A Backstage `catalog-info.yaml` (waits for #57, where portal-vs-Backstage is still open).
- An ADR stub per agent (ADRs record decisions; per-agent placeholders would clutter `docs/adr/`).
- A `delete-agent` command.
- Adding the new agent to the weekly eval workflow. That file is in `.github/`, a control path; the golden-path doc tells the owner which lines to add.

## Anti-goals (a failure even if it works)

- **A template that doesn't compile on its own.** No `{{placeholder}}` files; if the starter breaks, `pnpm test` fails.
- **A template that breaks the rules it's meant to teach.** It must pass every rule in `agents/README.md` and ADR-0020: a deterministic workflow, models only through LiteLLM by alias, tools from an allow-list, writes only by the workflow after the review gate, Temporal owning retries.
- **Generated code that needs a hand edit to pass CI**, or a generator that half-applies (leaves the repo broken when a step fails).
- **Touching control paths** (`.github/`, `CLAUDE.md`, `factory.yml`, `.claude/`, `.mcp.json`).

## Constraints

- $0. No model or cloud calls in `pnpm test`; the generator test must run offline inside `pnpm test`. The plan measures `pnpm test`'s current runtime first; the golden-path tests may add at most 30 seconds to it.
- Pinned versions; no new dependency unless essential (Node's own `fs`, `path` and `util.parseArgs` are enough for the generator).
- Synthetic data only.

## Approaches considered

| Approach | Trade-off | Decision |
|---|---|---|
| **Live starter agent**: `templates/agent/` and `templates/mcp-server/` are real workspace packages named `starter`, built and tested by every `pnpm test`; the generator copies and renames them and adds wiring at marked spots | The template is always known to work. Renaming must be careful (one token, several spellings) | **Chosen** |
| Placeholder files (Plop/Handlebars `{{name}}`) | Easy to read, but the template never compiles itself; only a scaffold-into-temp test catches breakage, slower and later | Rejected |
| Copy the Invoice Exception Resolver and strip it | Nothing new to maintain, but every agent starts with invoice code to delete, and invoice changes break the generator | Rejected |

Other choices the owner made:

| Question | Choice |
|---|---|
| Patterns | One template capturing the key patterns (no `--pattern` flag) |
| Template flow | The full safe loop: read → model step → rule → review gate → write |
| Tools | Generate a stub MCP server with the agent, so it runs end to end on k3d |
| Portal | The agent appears as built, in neutral words, with a Live Run graph |
| Evals | A promptfoo suite with tuned and held-out sets |
| Extras | `business-case.md` stub; no ADR stub, no `catalog-info.yaml` |

## Design

### The command

```
pnpm create-agent <name> [--industry <industry>] [--title "<Display Name>"] [--dry-run]
```

- `<name>`: kebab-case, `^[a-z][a-z0-9]*(-[a-z0-9]+)*$`, not `starter`, and not already used by an agent package, an MCP server, a registry id or a task queue. Because the API finds a case's agent by `startsWith(casePrefix)`, the name is also refused when `<name>-` starts with an existing case prefix or an existing prefix starts with `<name>-` (e.g. `cve-scan` against `cve-`). Otherwise it exits with an error and changes nothing.
- **Planned agents** (owner's decision, 2026-12-01): if `agents/<industry>/<name>/` already exists and holds only `business-case.md` (and optionally `README.md`), the generator scaffolds into it and keeps the existing `business-case.md` (and `README.md`) instead of the stubs. This is the main real use, e.g. `agents/financial-services/aml-alert-investigator`. Any other file in the folder means it refuses and changes nothing.
- `--industry`: defaults to `general`; must be an existing `agents/<industry>/` folder.
- `--title`: the portal name; defaults to the name in title case.
- `--dry-run`: prints every file it would create and every file and line it would change, and writes nothing.
- On success it prints the next steps: `pnpm install && pnpm test`, `scripts/local/apply-k8s.sh`, open the portal, then fill in `business-case.md` and the industry README's table row (not edited automatically: free-form markdown).

**All or nothing.** The generator first computes every new file and every edited file in memory, checks every edit's marker is present exactly once, and only then writes. If any check fails, nothing is written.

The generator lives in `packages/create-agent/` (TypeScript, workspace package, compiled by `tsc -b`), and the root `package.json` gets `"create-agent": "pnpm build && node packages/create-agent/dist/main.js"`. *(Builder's call: the exact build step, as long as `pnpm create-agent` works from a fresh clone after `pnpm install`.)*

### Names

One token, `starter`, appears in the templates in these spellings, and is replaced by the new name's spelling of the same kind:

| Spelling | In the starter | For `vendor-onboarding` |
|---|---|---|
| kebab | `starter`, `mcp-starter`, `@agents/starter` | `vendor-onboarding`, `mcp-vendor-onboarding` |
| camel | `starterAgent`, `startStarterCase` | `vendorOnboardingAgent`, `startVendorOnboardingCase` |
| Pascal | `StarterCase` | `VendorOnboardingCase` |
| SCREAMING | `LITELLM_KEY_STARTER`, `MCP_STARTER_IMAGE` | `LITELLM_KEY_VENDOR_ONBOARDING`, `MCP_VENDOR_ONBOARDING_IMAGE` |
| Title | `Starter` (portal name) | `--title`, or `Vendor Onboarding` |

The word "starter" must not appear in the templates in any other sense. A test checks that the generated output contains no remaining `starter` in any spelling.

### Files

```
templates/
├── agent/                       # @agents/starter (workspace package, not registered in the worker)
│   ├── README.md                # how the agent works, with the flow diagram
│   ├── business-case.md         # the stub the generator copies (headings of the built agents' business cases)
│   ├── package.json, tsconfig.json
│   ├── skills/starter-policy/SKILL.md
│   ├── src/  agent.config.ts, index.ts, client.ts, schemas.ts, types.ts, signals.ts,
│   │        activities.ts, route.ts, prompts/, workflows/
│   ├── test/ workflow.test.ts (time-skipping), activities.test.ts (in-memory MCP), route.test.ts
│   └── evals/ promptfooconfig.yaml, sets.json, cases, assert/score/report
└── mcp-server/                  # @agents/mcp-starter
    ├── Dockerfile, package.json, tsconfig.json
    ├── src/ main.ts, server.ts, data.ts (synthetic records from a seeded generator)
    ├── test/ tools.test.ts
    └── k8s/  deployment.yaml, kustomization.yaml   # copied to platform/mcp/<name>/
```

The generator writes:

- `agents/<industry>/<name>/` from `templates/agent/`
- `apps/mcp-<name>/` from `templates/mcp-server/` (without `k8s/`)
- `platform/mcp/<name>/` from `templates/mcp-server/k8s/`
- `apps/web/src/domain/<name>.tsx` from a starter case sheet *(see Portal)*

`pnpm-workspace.yaml` gets `templates/*`, the root `tsconfig.json` gets both template references, and `vitest.config.ts`'s `include` gets `templates/*/test/**/*.test.ts`, so the starter is built and tested like any agent. The worker does not register the starter, so it never runs on a cluster.

### What the starter agent does (the safe loop)

A neutral, synthetic case: **review a request against a written policy and record the decision.** One case = one item in the stub server's data (an id, a requester, an amount in integer cents, a category, free text). It is deliberately generic so each new agent replaces the domain while keeping the structure.

| Step | Where | What it teaches |
|---|---|---|
| **Intake** | workflow | Input checked against a Zod schema; invalid input fails with `ApplicationFailure.nonRetryable` |
| **Read** | activity → `<name>:get_item` | Tools through the agent-kit allow-listed MCP client; `TOOL_CALL_OPTIONS` |
| **Propose** | activity → LiteLLM alias `smart` | Prompt with `PROMPT_VERSION`; the step's skill (`skills/<name>-policy`) put in the prompt; output checked against a Zod schema; `MODEL_CALL` (no SDK retries), `withHeartbeat`, `toActivityFailure`; usage recorded per step |
| **Route** | workflow, pure function in `route.ts` | Deterministic rule from `agent.config.ts` (an amount threshold in cents and an `alwaysFor` list of categories), with reason codes. No model in the decision |
| **Review gate** | workflow, `ReviewGate` from agent-kit | Approve, send back (re-runs Propose with the note, at most `review.maxRevisions` times), escalate; expires after `review.days` to "ended with a person" |
| **Write** | activity → `<name>:record_decision` | Write tools called only by the workflow, never offered to the model; idempotent by case id |

Cases under the threshold and outside `alwaysFor` skip the gate and write directly, so the template shows both outcomes. *(Builder's call: the default threshold, chosen so the sample case goes to the gate.)*

The workflow exposes a `caseState` query using the field names the API's generic summary path reads (`stage`, `status`, `route.reasons`, `timeline` with `state`, `usage`), plus sources, proposal and decision. The portal is not fully generic today: `summarize()` in `apps/api/src/app.ts` falls back to invoice fields, and `CaseTable.tsx` and `Overview.tsx` branch on agent ids. Part of this work is making those fallbacks neutral (driven by `caseTitle` and the state fields above) so a generated agent needs no per-agent branch. *(Builder's call: the exact fallbacks, verified against the existing three agents' tests.)*

`agent.config.ts` holds: task queue (`<name>`), LiteLLM key variable (`LITELLM_KEY_<NAME>`), model alias per step, the MCP allow-list (`<name>:get_item` for activities, `<name>:record_decision` for the workflow only; server names carry no `mcp-` prefix, because `mcpServerUrl` adds it to reach the Service `mcp-<name>`), the skills per step, the routing values, and the review clock.

### The stub MCP server

Built on `packages/mcp-server-kit` like `apps/mcp-docs` and `apps/mcp-osv`: Streamable HTTP on 8080 at `/mcp`, `/healthz`, `ALLOWED_HOSTS`.

- `get_item(item_id)` (read): returns a record from synthetic data built into the image by a seeded generator. Two seeds produce the tuned and held-out eval sets; one fixed item (`ITEM-0001`) is the portal's sample case and is the same in every seed.
- `list_items()` (read): ids, for the sample-case button and evals.
- `record_decision(case_id, item_id, outcome, note)` (write): stores in memory, idempotent by `case_id`, returns what was stored. State is lost on restart; that's acceptable for a stub and is stated in its README.

No credentials and no ServiceAccount token. Ingress comes only from the worker, through the shared `mcp-from-worker` policy (the pod carries `app.kubernetes.io/component: mcp-server`); its own NetworkPolicy allows no egress except DNS. The deployment copies `platform/mcp/osv/deployment.yaml`'s security settings (non-root, read-only root filesystem, dropped capabilities, requests and a memory limit).

### Wiring the generator edits

Each edited file gets a marker comment (`create-agent: <slot>`) added once, as part of this work, next to the list it extends. The generator inserts one line (or block) above each marker. JSON files (`tsconfig.json`, `apps/worker/package.json`, `apps/api/package.json` if it needs the config import) are edited by parsing and re-serialising with the file's existing formatting.

| File | What is added |
|---|---|
| `tsconfig.json` | references to the agent and its server |
| `apps/worker/package.json`, `apps/worker/tsconfig.json` | dependency and reference |
| `apps/worker/src/agents.ts` | import and list entry |
| `apps/api/src/registry.ts` (+ its package.json/tsconfig if the config is imported) | a built `AgentEntry` in neutral words (below), and the server in `MCP_SERVERS` |
| `apps/api/src/demo.ts` | the sample-case start (below), and the model activities in `MODEL_ACTIVITIES` so Live Run's kill-worker demo works |
| `apps/web/src/live/graphs.ts` | a `LIVE_GRAPHS` entry: Read → Propose → Route (Policy) → Review Gate (Person) → Record |
| `apps/web/src/domain/index.ts` | the `DOMAIN` entry for the generated case sheet |
| `scripts/lib/k8s.sh` | `AGENT_BUDGETS_USD` entry (default $2), the `wait_for_mcp` list and its log line |
| `scripts/local/apply-k8s.sh`, `scripts/gke/apply-k8s.sh` | `build-push.sh mcp-<name>` |
| `platform/mcp/kustomization.yaml` | the server's folder |
| `platform/k8s/overlays/{local,gke}/kustomization.yaml` | image replacement for `MCP_<NAME>_IMAGE` |
| `platform/k8s/overlays/{local,gke}/images.env.example` | an example `MCP_<NAME>_IMAGE` line |

Editing `platform/` and `scripts/` here is in scope: these are manifest and list edits the task is about, and nothing is run against a cloud.

### Portal

- **Registry entry:** `built: true`, task queue, `caseType`, `casePrefix: "<name>-"`, `stateQuery: "caseState"`, `keyAlias: "agent-<name>"`, `tools: ["<name>"]`, `models: "smart"`, `schedule.reviewDays` and `approval` read from the agent's config (as the invoice entry does), `guardrails` (allow-list; writes by the workflow only; gateway budget and injection check), `writes: { "<name>:record_decision": { label: "Decision recorded" } }`, `caseTitle` set (the generic summary path in `apps/api/src/app.ts` otherwise titles cases by invoice fields), `vocabulary` left to the neutral defaults, the standard `layout`, and a generic avatar (a new `starter.svg` the generator points at; the developer swaps it).
- **Case sheet:** the generated `apps/web/src/domain/<name>.tsx` is built only from shared parts (`StepStrip`, `SheetHead`, `SheetColumns`, `ReviewBar`, `Fact`, `KvRow`, `RuleLine`), like `research-summarize.tsx`, with an `Actions` component holding a "Start Sample Case" button and an `Empty` text. The starter's sheet lives at `templates/web/starter.tsx` and is included in `apps/web`'s own type-check and build (its `tsconfig.json` include), so it can't rot. `apps/web` is not part of the root `tsc -b`, so this check runs where the web build runs. *(Builder's call: whether to also add a web type-check to `pnpm test`, within the time budget.)*
- **Starting a case:** behind `DEMO_CONTROLS`, like the other `/api/demo/*` routes. `POST /api/demo/<name>-sample` starts the workflow on `ITEM-0001` with workflow id `<name>-<time>`, the same style as `/api/demo/research-brief`. *(Builder's call: one generic `/api/demo/:agent/sample` with a small starters map is acceptable instead, if it's simpler and keeps per-agent code in one place.)*

### Evals

`templates/agent/evals/` follows the invoice agent's held-out design: `sets.json` with a `tuned` set (seed A) and a `heldout` set (seed B, `heldOut: true`, `heldOutSince` set to the scaffold date), each case labelled with its expected route (gate or direct) and outcome. The promptfoo provider starts cases through Temporal on k3d, as the existing suites do; `scripts/local/agent-evals.sh <name> [tuned|heldout]` runs any scaffolded agent's suite. *(Builder's call: whether that script is generic or generated per agent.)* The scoring logic gets a unit test that runs in `pnpm test` (like `research-summarize/test/evals.test.ts`).

### Tests that keep the path working

1. **The starter's own tests**, in every `pnpm test`: workflow (time-skipping server; activities mocked; covers direct route, gate approve, send back, escalate, expiry, invalid input), activities against an in-memory MCP server (allow-list refusal of an unlisted tool, schema rejection of bad model output), `route.ts` table tests, MCP server tool tests, eval scoring.
2. **The generator test** (`packages/create-agent/test/`), in every `pnpm test`:
   - Generates `probe-agent` into a temporary copy of the repo's tracked files, with `node_modules` linked from the real repo so nothing is installed.
   - Asserts: every marker got its line; no `starter` remains in any generated file in any spelling; running it again with the same name fails and changes nothing; an invalid name fails and changes nothing; `--dry-run` writes nothing.
   - Type-checks the result (`tsc -b` over the new packages, worker and API; `apps/web` is not in the root `tsc -b` build, so its check is `tsc --noEmit -p apps/web` if it fits the budget) and runs the new agent's workflow test. Reusing the real repo's `dist/` and `tsbuildinfo` in the copy is allowed.
   - *(Builder's call: how to make the new package resolvable without `pnpm install`, e.g. linking `node_modules/@agents/probe-agent` in the temp copy. If the full type-check pushes `pnpm test` over the +30 s budget, type-check the new agent, the worker and the API only, and say so in the plan.)*
3. **Manual, once, before the PR:** scaffold an agent on k3d, start the sample case from the portal, approve it, see it finish; then delete the scaffold. Recorded in the PR description.

No `.github/` change is needed: CI already runs `pnpm test`.

### Docs and records

- `docs/golden-path.md`: the five-minute tutorial (scaffold, test, run on k3d, start a case, approve), what to change first (schemas, skill, prompt, tools, vocabulary, business case), the paved-road rules (link `agents/README.md` "Rules"; what you may change freely vs. what needs an ADR, e.g. a new kind of external access), and the lines the owner adds to `.github/workflows/evals-weekly.yml` to include a new agent's suite.
- `agents/README.md`, "Adding an agent": replaced by the command and a link to the tutorial.
- **ADR-0023, "Golden path: one starter template"**: the one-template decision, the live-starter approach, what is generated, and the changes from the DevEx spec. It amends ADR-0016 by adding a top-level `templates/` folder (things that belong to the golden path); ADR-0016 gets an "Amended by ADR-0023" line, and `CLAUDE.md`'s Layout section needs the same line (a control path: the owner edits it). The README tech-stack table gets its row.
- `apps/api/src/registry.ts`: the research agent's blurb ("The template agent…") is reworded so it no longer claims to be the template.

### Changes from the DevEx spec

| DevEx spec (21 Nov) | This design | Why |
|---|---|---|
| `--pattern <exception\|research\|remediation>` | No pattern flag; one template | Owner's direction; ADR-0019 has five patterns, not three |
| Always `agents/general/<name>/` | `--industry`, default `general` | ADR-0016 groups agents by industry |
| Template in `templates/agent/` | Same, plus `templates/mcp-server/` and `templates/web/` | Tools are MCP servers (ADR-0020); the portal needs a case sheet |
| Generates `catalog-info.yaml` and an ADR stub | Neither; a `business-case.md` stub instead | Backstage is undecided (#57); ADRs record decisions |
| CI scaffolds into a temp dir | A test inside `pnpm test` does | Same protection, no `.github/` change |

## Left to the builder

Marked *(Builder's call)* above, plus: exact prompt and skill wording, synthetic data fields beyond those named, file-level structure inside `src/`, and the order of work in the plan.
