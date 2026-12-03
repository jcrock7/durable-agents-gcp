# Golden Path (`pnpm create-agent`) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One command, `pnpm create-agent <name>`, generates a working agent (full safe loop), its stub MCP server, its portal wiring, a business-case stub and an eval suite, all passing `pnpm test` with no hand edits.

**Architecture:** A live starter agent (`templates/agent`, package `@agents/starter`) and a live stub MCP server (`templates/mcp-server`, `@agents/mcp-starter`) are workspace packages built and tested by every `pnpm test`. The generator (`packages/create-agent`) copies them with a `starter` → `<name>` rename, copies the starter's portal sheet, and inserts wiring lines above `create-agent: <slot>` marker comments, computing everything in memory before writing anything. A second test runs the generator against a temporary copy of the repo and compiles and tests the result.

**Tech Stack:** TypeScript 7 (ESM, `tsc -b`), pnpm 12 workspaces, Temporal TS SDK 1.25.0, MCP SDK 1.32.2, AI SDK 7 via LiteLLM, Zod 4.6.7, vitest 5.1.0, React (apps/web), kustomize.

**Spec:** `docs/superpowers/specs/2026-12-01-golden-path-create-agent-design.md`

## Global Constraints

- $0: no model or cloud calls in `pnpm test`; the generator test runs offline.
- Golden-path tests add at most 30 seconds to `pnpm test` (baseline measured in Task 1).
- Pin versions exactly; reuse the versions already in the repo (`@temporalio/* 1.25.0`, `@modelcontextprotocol/sdk 1.32.2`, `zod 4.6.7`, `ai 7.0.162`). No new third-party dependency in the generator (Node's `fs`, `path`, `child_process`, `util.parseArgs` only).
- Never modify `.github/`, `CLAUDE.md`, `factory.yml`, `.claude/`, `.mcp.json`. Do not run anything in `platform/` or `scripts/gcp`, `scripts/gke` against a cloud.
- Every rule in `agents/README.md` "Rules" and ADR-0020 holds in the starter: workflows deterministic and importing only `@agents/agent-kit/workflow`; models only via LiteLLM alias with `MODEL_CALL` inside `withHeartbeat`; errors via `toActivityFailure`; invalid input → `ApplicationFailure.nonRetryable`; tools only via `McpToolbox` with the allow-list; write tools `workflowOnly`.
- Tool refs have no `mcp-` prefix: `starter:get_item`, `starter:list_items`, `starter:record_decision` (Service `mcp-starter`).
- Synthetic data only.
- Name rule: `^[a-z][a-z0-9]*(-[a-z0-9]+)*$`, not `starter`.

## Review Focus

1. **Generator run twice, or after a failed run** → the second run refuses and changes nothing; a failure part-way never leaves edited files (Task 7: `refuses an existing agent and writes nothing`, `writes nothing when a marker is missing`).
2. **A name whose spellings collide with code** (`a1`, `x-y-z`, a name containing `starter` such as `starter-kit`) → refused or renamed correctly, never a half-renamed identifier (Task 6: `names` tests, including `starter-kit` refused because the leftover-token check can't tell it apart).
3. **Case-prefix overlap** (`cve-scan`, `research-x`, `invoice`) → refused before anything is written (Task 6: `refuses a name whose case prefix overlaps`).
4. **Planned folder with extra files** (business case + a notes file) → refused; with only `business-case.md` → filled in and the business case kept byte-for-byte (Task 7).
5. **Reviewer sends back more than `review.maxRevisions` times, or never answers** → the case ends with a person, nothing is written (Task 3: `escalates after too many send-backs`, `expires to a person after review.days`).

---

## File structure

```
templates/
├── agent/                                  @agents/starter
│   ├── package.json  tsconfig.json  README.md  business-case.md
│   ├── skills/starter-policy/SKILL.md
│   ├── src/agent.config.ts  schemas.ts  types.ts  route.ts  signals.ts  prompts/index.ts
│   │       activities.ts  workflows/index.ts  workflows/case.workflow.ts  client.ts  index.ts
│   ├── test/route.test.ts  activities.test.ts  workflow.test.ts  evals.test.ts
│   └── evals/promptfooconfig.yaml  sets.json  cases.mjs  tests.mjs  provider.mjs  assert.mjs  score.mjs  report.mjs
└── mcp-server/                             @agents/mcp-starter
    ├── package.json  tsconfig.json  Dockerfile  README.md
    ├── src/data.ts  server.ts  main.ts
    ├── test/tools.test.ts
    └── k8s/deployment.yaml  kustomization.yaml
apps/web/src/domain/starter.tsx             the starter's case sheet (compiled by apps/web, not in DOMAIN)
packages/create-agent/
├── package.json  tsconfig.json
├── src/names.ts  checks.ts  snippets.ts  plan.ts  apply.ts  main.ts
└── test/names.test.ts  plan.test.ts  e2e.test.ts
scripts/local/agent-evals.sh
docs/golden-path.md  docs/adr/0023-golden-path-starter-template.md
```

Deviation from the spec (builder's call, recorded in ADR-0023): the starter's sheet lives at `apps/web/src/domain/starter.tsx` instead of `templates/web/`, so its relative imports are identical after copying and `apps/web`'s own type-check covers it with no tsconfig change.

---

### Task 1: Workspace plumbing and baseline

**Files:**
- Modify: `pnpm-workspace.yaml`, `vitest.config.ts`, `tsconfig.json`, `pnpm-lock.yaml`

- [ ] **Step 1:** Run `time pnpm test` on a clean build twice; record the second wall time in the PR description as the baseline.
- [ ] **Step 2:** Add `- templates/*` to `pnpm-workspace.yaml` `packages`; add `"templates/*/test/**/*.test.ts"` to `vitest.config.ts` `include`. (tsconfig references are added by Tasks 2 and 3 as the packages appear.)
- [ ] **Step 3:** `pnpm install` and `pnpm test`. Expected: PASS, no change in test count.
- [ ] **Step 4:** Commit: `chore: add templates/ to the workspace and test globs`.

### Task 2: Stub MCP server template

**Files:**
- Create: `templates/mcp-server/**` (see file structure), `templates/mcp-server/k8s/deployment.yaml` (copy `platform/mcp/osv/deployment.yaml` security settings: ServiceAccount `mcp-starter` with `automountServiceAccountToken: false`, Deployment, Service port 8080, labels `app.kubernetes.io/name: mcp-starter`, `app.kubernetes.io/component: mcp-server`, image `MCP_STARTER_IMAGE`, `ALLOWED_HOSTS` for `mcp-starter[.agents[.svc[.cluster.local]]],localhost`, requests 50m/64Mi, limit 128Mi; a NetworkPolicy `mcp-starter-egress` allowing egress to DNS only)
- Modify: `tsconfig.json` (reference `templates/mcp-server`)
- Test: `templates/mcp-server/test/tools.test.ts`

**Interfaces:**
- Produces:
  - `data.ts`: `interface Item { id: string; requester: string; amountCents: number; category: "software" | "hardware" | "travel" | "services"; text: string; label: "approved" | "rejected" }` (`label` is the eval ground truth: "rejected" when the text is one of the generator's no-business-reason texts; the server never returns it); `function generateItems(seed: number, count?: number /* default 40 */): Item[]` (deterministic; `ITEM-0001` is identical for every seed: requester "Sample Requester", 125000 cents, "software", "Annual licence renewal for the design team"); `const SEEDS = { tuned: 20931, heldout: 41207 } as const`.
  - `server.ts`: `function createStarterServer(store: Map<string, Decision>, items: Item[]): McpServer` with tools `get_item({ item_id })` (readOnlyHint; unknown id → `isError`), `list_items()` (ids only), `record_decision({ case_id, item_id, outcome: "approved" | "rejected" | "escalated", note })` (idempotent by `case_id`: a repeat returns the first stored record unchanged, with `repeated: true`); `interface Decision { caseId: string; itemId: string; outcome: string; note: string; recordedAt: string }`.
  - `main.ts`: `serveMcp({ name: "starter", createServer: () => createStarterServer(store, generateItems(SEEDS.tuned).concat(generateItems(SEEDS.heldout).slice(1))) })` with one module-level `store`.
  - package exports `"."` → `dist/server.js` (so the agent's tests can import `createStarterServer` and `generateItems`).

- [ ] **Step 1: Write failing tests** in `tools.test.ts` (connect via `InMemoryTransport.createLinkedPair()` as `agents/technology/cve-remediator/test/activities.test.ts:88` does):
  - `generateItems is deterministic per seed and differs between seeds` — `generateItems(1)` deep-equals `generateItems(1)`; `generateItems(SEEDS.tuned)[5]` ≠ `generateItems(SEEDS.heldout)[5]`.
  - `ITEM-0001 is the same in every seed` — equal for both seeds, amountCents 125000.
  - `get_item returns the item and errors on an unknown id`.
  - `record_decision is idempotent by case_id` — second call with a different outcome returns the first outcome and `repeated: true`.
  - `list_items lists ids only`.
- [ ] **Step 2:** `pnpm build && pnpm exec vitest run templates/mcp-server` → FAIL (module missing).
- [ ] **Step 3:** Implement `data.ts`, `server.ts`, `main.ts`, `package.json` (deps `@agents/mcp-server-kit workspace:*`, `@modelcontextprotocol/sdk 1.32.2`, `zod 4.6.7`), `tsconfig.json` (as `apps/mcp-docs`), `Dockerfile` (copy `apps/mcp-osv/Dockerfile`, filter `@agents/mcp-starter`, path `templates/mcp-server`, no fixtures line), `README.md` (tools, in-memory state lost on restart), `k8s/*`. Use a small seeded PRNG (mulberry32) in `data.ts`.
- [ ] **Step 4:** Same command → PASS. Also `kustomize build templates/mcp-server/k8s` if kustomize is available; otherwise skip and note it.
- [ ] **Step 5:** Commit: `feat(templates): stub MCP server for the starter agent`.

### Task 3: Starter agent: config, route, schemas, workflow

**Files:**
- Create: `templates/agent/{package.json,tsconfig.json}`, `src/{agent.config.ts,schemas.ts,types.ts,route.ts,signals.ts,workflows/index.ts,workflows/case.workflow.ts,client.ts,index.ts}`, `test/{route.test.ts,workflow.test.ts}`
- Modify: `tsconfig.json` (reference `templates/agent`)

**Interfaces:**
- Produces:
  - `agentConfig` (plain data, `as const`): `name: "starter"`, `title: "Starter"`, `taskQueue: "starter"`, `workflowType: "reviewStarterCase"`, `casePrefix: "starter-"`, `apiKeyEnv: "LITELLM_KEY_STARTER"`, `models: { propose: "smart" }`, `tools: { allow: ["starter:get_item", "starter:list_items", "starter:record_decision"], workflowOnly: ["starter:record_decision"] }`, `skills: { propose: ["starter-policy"] }`, `approval: { amountCents: 50000, alwaysFor: ["services"] }`, `review: { days: 7, maxRevisions: 2 }`. The sample item (125000 cents) is over the threshold, so it goes to the gate.
  - `schemas.ts`: `CaseInput = z.object({ itemId: z.string().regex(/^ITEM-\d{4}$/) })`; `Proposal = z.object({ outcome: z.enum(["approved", "rejected"]), rationale: z.string().min(1).max(2000), citedFields: z.array(z.string()).min(1) })`.
  - `route.ts`: `function route(item: { amountCents: number; category: string }, proposal: { outcome: string }, config = agentConfig.approval): { needsPerson: boolean; reasons: string[] }` — reasons `"over_amount"` when `amountCents >= amountCents threshold`, `"category_<category>"` when in `alwaysFor`, `"rejection"` when the proposal rejects.
  - `types.ts`: `CaseState = { stage: "reading" | "proposing" | "awaiting_review" | "recording" | "done" | "failed"; status: "approved" | "rejected" | "escalated" | "expired" | null; itemId: string; item?: Item; proposal?: Proposal & { version: number }; route?: { needsPerson: boolean; reasons: string[] }; decision?: { by: string; outcome: string; note?: string }; timeline: Array<{ name: string; at: string; state: "done" | "now" | "failed"; detail?: string }>; usage: Array<{ step: string; costUsd: number; tokens?: number }>; sources: Array<{ id: number; label: string; ref: string }>; promptVersion?: string; skillVersions?: Record<string, string> }`; `CaseResult = { status: NonNullable<CaseState["status"]>; itemId: string; outcome?: string }`.
  - `signals.ts`: `caseStateQuery = defineQuery<CaseState>("caseState")`; re-export `reviewUpdate`, `ReviewDecision`, `ReviewAck` from `@agents/agent-kit/workflow`.
  - `workflows/case.workflow.ts`: `async function reviewStarterCase(input: CaseInput): Promise<CaseResult>`. Activities used: `readItem({ itemId }) → Item`, `proposeOutcome({ item, revision?: { feedback: string; previous: Proposal } }) → { proposal: Proposal; costUsd: number; promptVersion: string; skillVersions: Record<string,string> }`, `recordDecision({ caseId, itemId, outcome, note }) → { repeated: boolean }`. Order: validate input (nonRetryable `"invalid_input"`), read, propose, route; if `!needsPerson` record and finish `status: proposal.outcome`; else `ReviewGate({ allowEscalate: true })`, wait `review.days` days: approve → record proposal's outcome; send back → re-propose with feedback (version+1), after `maxRevisions` send-backs end `status: "escalated"` without writing; escalate → `"escalated"`, no write; timeout → `"expired"`, no write. Every step appends to `timeline`; usage appended per propose.
  - `client.ts`: `startStarterCase(client: Client, input: CaseInput, workflowId?: string)` (default id `${agentConfig.casePrefix}${Date.now().toString(36)}`), `getCaseState(handle)`, `submitReview(handle, decision)`.
  - `index.ts`: `export const starterAgent: AgentRegistration` (as research-summarize's `index.ts`), re-export `agentConfig` and types.
  - `package.json` exports `"."`, `"./client"`, `"./config"` (→ `dist/agent.config.js`), as `agents/general/invoice-exception-resolver/package.json`.

- [ ] **Step 1: Write failing tests.** `route.test.ts`: table over (49999 cents, software, approved) → `{ needsPerson: false, reasons: [] }`; (50000, software, approved) → `["over_amount"]`; (100, services, approved) → `["category_services"]`; (100, travel, rejected) → `["rejection"]`. `workflow.test.ts` (time-skipping, activities mocked, pattern from `agents/general/research-summarize/test/workflow.test.ts`): `records directly when no person is needed` (recordDecision called once, status approved); `waits at the gate and records after approval`; `re-proposes with the reviewer's feedback when sent back` (proposeOutcome second call gets `revision.feedback`, `proposal.version === 2`); `escalates after too many send-backs` (3 send-backs → status escalated, recordDecision not called); `escalate ends with a person and writes nothing`; `expires to a person after review.days` (no decision; status expired; recordDecision not called); `fails invalid input without retrying` (`itemId: "x"` → WorkflowFailedError with ApplicationFailure type `invalid_input`).
- [ ] **Step 2:** `pnpm build && pnpm exec vitest run templates/agent` → FAIL.
- [ ] **Step 3:** Implement the files above. `activities.ts` may be a typed stub (`export type Activities = ReturnType<typeof createActivities>` with bodies throwing "not implemented") until Task 4.
- [ ] **Step 4:** Same command → PASS.
- [ ] **Step 5:** Commit: `feat(templates): starter agent workflow, routing and config`.

### Task 4: Starter agent: activities, skill, prompt

**Files:**
- Create/replace: `templates/agent/src/activities.ts`, `src/prompts/index.ts`, `skills/starter-policy/SKILL.md`, `README.md`, `business-case.md`
- Test: `templates/agent/test/activities.test.ts`

**Interfaces:**
- Consumes: `createStarterServer`, `generateItems`, `SEEDS` from `@agents/mcp-starter` (dev dependency only); Task 3 types.
- Produces: `createActivities({ models, connect = (s) => connectHttp(s), skillRoots = [<package>/skills] }: { models: ReturnType<typeof createModels>; connect?: (server: string) => Promise<McpConnection>; skillRoots?: string[] })` returning `{ readItem, proposeOutcome, recordDecision }`; `PROMPT_VERSION = "2026-12-01.1"`.
- Behaviour: `readItem` and `recordDecision` call the toolbox with caller `"workflow"`; `proposeOutcome` calls `generateObject` (schema `Proposal`) with `models.smart`, `MODEL_CALL` options, inside `withHeartbeat`, system prompt = prompt text + `skillsPrompt(skills)`; all three wrap errors with `toActivityFailure`; `costUsd` from `gatewayCostUsd`.

- [ ] **Step 1: Write failing tests** (in-memory server from `@agents/mcp-starter`; a fake `models` object as in `agents/technology/cve-remediator/test/activities.test.ts`): `readItem returns the item through the allow-listed tool`; `refuses a tool outside the allow-list` (a toolbox call to `starter:not_listed` rejects); `proposeOutcome puts the policy skill in the prompt and returns its version` (captured system prompt contains the SKILL.md body; `skillVersions["starter-policy"] === "1.0.0"`); `proposeOutcome rejects model output that fails the schema` (fake model returns `{ outcome: "maybe" }` → throws, non-retryable failure type per `toActivityFailure`); `recordDecision is safe to retry` (two calls, second `repeated: true`).
- [ ] **Step 2:** `pnpm build && pnpm exec vitest run templates/agent/test/activities.test.ts` → FAIL.
- [ ] **Step 3:** Implement. SKILL.md front matter `name: starter-policy`, `description`, `version: 1.0.0`; body: approve requests that fit their category's purpose, reject ones with no business reason, cite the item fields used. README: purpose, the five-step flow diagram (mermaid, as other agent READMEs), "what to change first" list. `business-case.md`: headings copied from `agents/general/invoice-exception-resolver/business-case.md` with one-line prompts under each.
- [ ] **Step 4:** Same command → PASS; then `pnpm test` → PASS.
- [ ] **Step 5:** Commit: `feat(templates): starter agent activities, policy skill and prompt`.

### Task 5: Starter evals

**Files:**
- Create: `templates/agent/evals/*` (see file structure), `templates/agent/test/evals.test.ts`, `scripts/local/agent-evals.sh`

**Interfaces:**
- `sets.json`: `{ tuned: { seed: 20931, heldOut: false, ... }, heldout: { seed: 41207, heldOut: true, heldOutSince: "2026-12-01", frozenAtPrompt: "2026-12-01.1", exclude: ["ITEM-0001"], ... } }` (same shape as the invoice agent's).
- `cases.mjs`: `casesFor(set: "tuned" | "heldout"): Array<{ id: string; itemId: string; expectRoute: "gate" | "direct"; expectOutcome: "approved" | "rejected" }>` derived from `generateItems(seed)` and `route()`; expected outcome from `Item.label` (Task 2).
- `score.mjs`: `scoreCase(caseDef, summary): { pass: boolean; checks: Array<[name, ok, detail]> }` with checks `route`, `outcome`, `cited`.
- `provider.mjs`: starts `reviewStarterCase` on task queue `starter` via `TEMPORAL_ADDRESS`, waits for `awaiting_review` or done via `caseState`, never approves (terminates gated runs after reading state).
- `scripts/local/agent-evals.sh <agent-dir> [tuned|heldout|all]`: generic version of `scripts/local/research-evals.sh` (port-forward Temporal, run promptfoo 0.125.1 on `<agent-dir>/evals`, write `RESULTS.md`).

- [ ] **Step 1: Write failing tests** in `evals.test.ts`: `the held-out set never contains the sample item` (heldout excludes `ITEM-0001`) and `the two seeds produce different cases`; `scoreCase passes a matching summary`; `scoreCase fails a wrong route`; `scoreCase fails a proposal with no cited fields`.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit: `feat(templates): starter eval suite with tuned and held-out sets`.

### Task 6: Generator: names and checks

**Files:**
- Create: `packages/create-agent/{package.json,tsconfig.json}`, `src/names.ts`, `src/checks.ts`, `test/names.test.ts`
- Modify: `tsconfig.json` (reference), root `package.json` script `"create-agent": "tsc -b packages/create-agent && node packages/create-agent/dist/main.js"`

**Interfaces:**
- `names.ts`: `interface Names { kebab: string; camel: string; pascal: string; screaming: string; title: string }`; `namesOf(name: string, title?: string): Names`; `rename(text: string, n: Names, kind: "code" | "markdown"): string` applying, in order: `STARTER` → screaming; `"Starter"` (quoted) → JSON-quoted title; `Starter` → pascal (code) or title (markdown); `starter(?=[A-Z])` → camel; `starter` → kebab. `renamePath(path: string, n: Names): string` (kebab only).
- `checks.ts`: `interface Repo { root: string; read(path: string): string | undefined; list(dir: string): string[] }`; `checkName(repo: Repo, name: string, industry: string): { ok: true; planned: boolean } | { ok: false; error: string }` covering: regex, `starter`, names containing `starter` (refused: the leftover check can't tell them apart), industry folder exists, existing `agents/*/<name>` (allowed only as a planned folder: entries ⊆ `{business-case.md, README.md}`), `apps/mcp-<name>`, `platform/mcp/<name>`, registry id or task queue in `apps/api/src/registry.ts`, and case-prefix overlap against every `casePrefix: "..."` in the registry and the starter's.

- [ ] **Step 1: Write failing tests:** `namesOf("vendor-onboarding")` → camel `vendorOnboarding`, pascal `VendorOnboarding`, screaming `VENDOR_ONBOARDING`, title `Vendor Onboarding`; `rename` on `"import { starterAgent } from '@agents/starter'; const LITELLM_KEY_STARTER; title: \"Starter\"; class StarterCase"` gives the expected string; markdown `# Starter` → `# Vendor Onboarding`; `checkName` refusals: `Bad_Name`, `starter`, `starter-kit`, `research-summarize` (exists), `cve-scan` (prefix overlap with `cve-`), `research` (overlap with `research-`), unknown industry; acceptance: `vendor-onboarding`; planned: `aml-alert-investigator` in `financial-services` → `{ ok: true, planned: true }`; planned folder with an extra file → refused. Use an in-memory `Repo` fake plus one test against the real repo root.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit: `feat(create-agent): name spellings and safety checks`.

### Task 7: Generator: markers, plan and apply

**Files:**
- Create: `packages/create-agent/src/{snippets.ts,plan.ts,apply.ts,main.ts}`, `test/plan.test.ts`
- Modify (add one `create-agent: <slot>` marker comment each, no behaviour change): `apps/worker/src/agents.ts` (`worker-import`, `worker-list`), `apps/api/src/registry.ts` (`api-import`, `api-agents` — the built entries' end, before the planned entries; `api-mcp-servers`), `apps/api/src/demo.ts` (`api-model-activities`, `api-demo-start`, `api-import`), `apps/web/src/live/graphs.ts` (`web-graphs`), `apps/web/src/domain/index.ts` (`web-domain-import`, `web-domain`), `scripts/lib/k8s.sh` (`budgets`, `mcp-wait`), `scripts/local/apply-k8s.sh` and `scripts/gke/apply-k8s.sh` (`build-push`), `platform/mcp/kustomization.yaml` (`mcp-resources`), `platform/k8s/overlays/{local,gke}/kustomization.yaml` (`image-replacements`), `platform/k8s/overlays/{local,gke}/images.env.example` (`images`). Also add the `mcp-osv`/`mcp-github`/`mcp-sandbox-runner` rows missing from `MCP_SERVERS` only if a test needs it — otherwise leave as is.
- Create: `apps/web/src/domain/starter.tsx` (`StarterCase`, `StarterActions` with a "Start Sample Case" button posting to `/api/demo/starter-sample`, `StarterEmpty`), built only from shared parts as `apps/web/src/domain/research-summarize.tsx`.
- Modify: `apps/api/src/app.ts` generic summary: `ref: String(state.ref ?? state.invoiceId ?? run.workflowId)`; `apps/web/src/CaseTable.tsx`, `Overview.tsx`: no change unless the starter's rows render wrong in the API test below.

**Interfaces:**
- `snippets.ts`: one function per slot, `(n: Names, industry: string) => string`, returning the inserted text (lines end with `\n`, indentation matching the marker line). The registry snippet is the `AgentEntry` from the spec's Portal section (avatar `starter.svg`, `models: "smart"`, `tools: ["<kebab>"]`, `writes: { "<kebab>:record_decision": { label: "Decision recorded" } }`, `caseTitle: ["{itemId} · {proposal.outcome}", "{itemId}"]`, `schedule: { reviewDays: <camel>Config.review.days }`, `approval` from config). The demo-start snippet registers `POST /api/demo/<kebab>-sample` calling `start<Pascal>Case` on `ITEM-0001`.
- `plan.ts`: `interface FilePlan { creates: Map<string, string>; edits: Map<string, string> /* path → full new content */ }`; `planAgent(repo: Repo, opts: { name: string; industry: string; title?: string }): FilePlan` — throws `CreateAgentError` (message names the problem) for a failed `checkName` or a marker missing / present more than once. Copies `templates/agent/**` (excluding `node_modules`, `dist`) → `agents/<industry>/<kebab>/`, `templates/mcp-server/**` except `k8s/` → `apps/mcp-<kebab>/`, `templates/mcp-server/k8s/*` → `platform/mcp/<kebab>/`, `apps/web/src/domain/starter.tsx` → `apps/web/src/domain/<kebab>.tsx`; renamed with `rename`/`renamePath`; for a planned folder, skips `business-case.md` and `README.md` that exist. JSON edits (`tsconfig.json` refs, `apps/worker/package.json` + `tsconfig.json`, `apps/api/package.json` + `tsconfig.json`) parse, insert, and re-serialise with 2-space indent and a trailing newline.
- `apply.ts`: `applyPlan(root: string, plan: FilePlan, dryRun: boolean): string[]` (returns the change list; writes only when not dry-run; creates directories).
- `main.ts`: `parseArgs` for `<name> --industry --title --dry-run`; prints the change list and next steps (`pnpm install && pnpm test`, `scripts/local/apply-k8s.sh`, fill in business-case.md and the industry README row, add the eval suite to `.github/workflows/evals-weekly.yml` — owner edit); exit code 1 with the error message on `CreateAgentError`.

- [ ] **Step 1: Write failing tests** in `plan.test.ts` (against the real repo via a read-only `Repo`): `every slot has exactly one marker`; `plans the agent, server, manifests and sheet under the new name`; `leaves no starter token in any created or edited file` (regex `/starter|Starter|STARTER/` over created files and over the diff of edited files); `keeps a planned agent's business case` (fake repo with `agents/financial-services/aml-alert-investigator/business-case.md` → not in `creates`); `refuses an existing agent and writes nothing` (apply into a temp dir copy of two files; second plan throws; files unchanged); `writes nothing when a marker is missing` (fake repo missing `create-agent: budgets` → throws before any write); `dry run writes nothing`. Add to `apps/api/test/app.test.ts`: `a case with state.ref uses it as the case reference`.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement and add the markers. **Step 4:** Run → PASS; `pnpm test` and `pnpm --filter @agents/web typecheck` → PASS.
- [ ] **Step 5:** Commit: `feat(create-agent): plan and apply, with wiring markers`.

### Task 8: End-to-end generator test

**Files:**
- Create: `packages/create-agent/test/e2e.test.ts`

- [ ] **Step 1: Write the test** `scaffolds probe-agent into a copy of the repo that compiles and passes`: copy `git ls-files` into a temp dir (fs `cp`), symlink the root `node_modules`; for each workspace package dir copied, symlink its `node_modules` from the real repo, except `apps/worker`, `apps/api` and `apps/web`, whose `node_modules/@agents` become real directories of symlinks plus `@agents/probe-agent` → the new agent and `@agents/mcp-probe-agent` → the new server; the new packages get `node_modules` symlinked from `templates/agent` and `templates/mcp-server`. Run `main.ts` with `probe-agent`. Then `tsc -b` over `agents/general/probe-agent`, `apps/mcp-probe-agent`, `apps/worker`, `apps/api` (root tsconfig in the copy); `tsc --noEmit -p apps/web`; `vitest run agents/general/probe-agent/test/workflow.test.ts` in the copy. Expected all exit 0. Timeout 180 s.
- [ ] **Step 2:** Run `pnpm build && pnpm exec vitest run packages/create-agent/test/e2e.test.ts` → expect FAIL first only if something is missing; fix the generator, not the test.
- [ ] **Step 3:** Measure `pnpm test` again. If it exceeds the Task 1 baseline by more than 30 s, drop the web type-check from the e2e test first, then the copied workflow test (the starter's own workflow test still runs), and note which in the PR.
- [ ] **Step 4:** Commit: `test(create-agent): scaffold, compile and test a probe agent`.

### Task 9: Docs and records

**Files:**
- Create: `docs/golden-path.md`, `docs/adr/0023-golden-path-starter-template.md` (from `docs/adr/template.md`), `apps/web/public/avatars/starter.svg` (copy and recolour an existing avatar)
- Modify: `agents/README.md` ("Adding an agent" → the command + link), `docs/adr/0016-repository-structure.md` (Status line: "Amended by ADR-0023"), `README.md` (tech-stack row for ADR-0023), `apps/api/src/registry.ts` (research-summarize blurb no longer says "The template agent"; `pattern` stays), `docs/superpowers/specs/2026-11-21-devex-platform-design.md` (one line under component 3: "Superseded by 2026-12-01-golden-path-create-agent-design.md")

- [ ] **Step 1:** Write `docs/golden-path.md`: five-minute tutorial (scaffold → `pnpm install && pnpm test` → `scripts/local/apply-k8s.sh` → portal → Start Sample Case → approve), what to change first, paved road vs off-road (link the Rules; a new kind of external access or a write without the gate needs an ADR), and the exact lines to add to `.github/workflows/evals-weekly.yml` (owner edit). ADR-0023: Status Accepted, Date 2026-12-01, the decisions and the changes-from-DevEx-spec table from the spec, the sheet-location deviation.
- [ ] **Step 2:** `pnpm test` → PASS (docs only, plus the registry string).
- [ ] **Step 3:** Commit: `docs: golden path tutorial and ADR-0023`.

### Task 10: Verify for real

- [ ] **Step 1:** `pnpm create-agent demo-check --dry-run` prints the change list and writes nothing (`git status` clean).
- [ ] **Step 2:** `pnpm create-agent demo-check && pnpm install && pnpm test` → PASS. Then remove it: `git checkout -- . && git clean -fd agents apps platform` (inspect `git status` first; only the scaffold's paths).
- [ ] **Step 3:** If k3d and kubectl are available: scaffold, `scripts/local/apply-k8s.sh`, open the portal, Start Sample Case, approve, see "Decision recorded"; record what happened in the PR. If not available in the session, say so in the PR and leave this check to the owner.
- [ ] **Step 4:** Update PR #73's description (what was built, baseline vs new `pnpm test` time, owner follow-ups: `CLAUDE.md` Layout line for `templates/`, weekly evals lines).
