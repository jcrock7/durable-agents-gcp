# Evals for every deployed agent: design

- **Date:** 2026-12-01
- **Builds on:** `docs/superpowers/specs/2026-11-29-heldout-evals-and-dashboard-design.md` (merged in PR #33)
- **Agents:** Invoice Resolver (`agents/general/invoice-exception-resolver`), Research Analyst (`agents/general/research-summarize`), CVE Remediator (`agents/technology/cve-remediator`): the three the worker runs (`apps/worker/src/agents.ts`). The other folders under `agents/` have no code and are out of scope.

## Intent and why

The user wants to finish the evals work for every agent that is deployed, so all three stand on the same footing: a tuned and a held-out set, run records, and results on the portal's Evals page (which exists to demo evals to the portal's audience: executives and technical leaders, `PRODUCT.md`).

Today only the Invoice Resolver is on the page. The Research Analyst has a suite with tuned and held-out sets (`evals/cases.mjs`) that writes only `RESULTS.md`; the CVE Remediator has a suite of 8 labelled scenarios, no held-out set and no records. Neither has ever been run. The run record, the API and the page are shaped around the Invoice Resolver's measures (fixed measure keys, an "action" headline, type/action scenario columns, misses keyed by invoice id), so the other two cannot be shown without generalising them.

## Goals

- One general run-record shape (schema 2) that all three agents write and the page reads.
- Research Analyst and CVE Remediator write records from their eval scripts, under the same rule as the Invoice Resolver: complete runs on real models only.
- A held-out set for the CVE Remediator, so every deployed agent has one.
- The Evals page and headline pass rate work for any agent from its records.
- Held-out misses on the page are shown behind a control with a warning not to tune against them.

## Non-goals

- Running any suite. None can run in the cloud environment (they need the k3d cluster, real model keys, and for CVE the fleet repositories on GitHub). The page shows "Not run yet" until the user runs each script.
- Changing CI. The weekly workflow (`.github/workflows/evals-weekly.yml`) already runs the default sets of all three suites on main; it keeps doing so, and its records are not brought onto the page (the job is read-only and uploads only `RESULTS.md`). The page shows runs someone records and commits by hand. (User left this to me.)
- Red-team suites, or suites for agents that are not deployed.
- Changing what any suite measures, its targets, or its existing tuned cases.
- Changing the Markdown reports' own policies (the Research Analyst's `RESULTS.md` keeps listing only tuned misses).

## Anti-goals

- **Staged numbers.** Every figure comes from a run record. Nothing is estimated; a value a record lacks shows as "Not recorded".
- **Misleading labels.** No agent's figures are shown under another agent's measure names.
- **A held-out set that leaks.** Held-out cases must not be visible in ordinary demo use (for CVE: not swept by the daily sweep), and their misses must not invite tuning without a warning.
- **Breaking the Invoice Resolver's page.** Its two backfilled records and its headline must read the same after the migration.

## Constraints

- Portal rules (`PRODUCT.md`, `DESIGN.md`): facts come from the API; title case for labels; synthetic-data notice; phone layout; no new web dependencies.
- CVE service folders must be named `svc-*` (`src/ids.ts`, `src/schemas.ts`), and the daily sweep scans every `svc-*` folder of the fleet repository (`src/activities.ts`). A held-out service in the demo fleet would be swept in demos.
- The fleet repository is configured by `FLEET_GITHUB_REPO` on the worker (`apps/worker/k8s/deployment.yaml`) and the GitHub MCP server (`platform/mcp/github/deployment.yaml`); `cve-evals.sh` checks out the fleet's `baseline` tag for citation checks.
- CVE OSV and npm answers are replayed from recordings (`evals/fixtures/`, made by `scripts/record-fixtures.mjs`, carried in the osv image). Recording needs `api.osv.dev` (blocked in the cloud environment as of 2026-12-01; the npm registry is reachable) and `registry.npmjs.org`.
- Each CVE case takes several minutes; a full run of 8 is about an hour.

## Approaches considered

| Option | Trade-off | Decision |
|---|---|---|
| A. One general record shape; each agent's `report.mjs` maps its measures into it with a shared helper; agent-neutral page | One format and one page; a fourth agent is data, not code | **Chosen by the user** |
| B. A page section and record format per agent | Faster per agent, but diverging layouts and more code | Rejected |
| C. Map other agents into the invoice fields | Mislabels figures in front of the audience | Rejected |

Held-out misses: hidden (count only), shown, or shown behind a control with a warning. **The user chose shown behind a control with a warning.**

CVE held-out set: **the user chose to create one, for consistency.**

## Design

### 1. Run record, schema 2 (shared package)

A new workspace package `packages/eval-records` (`@agents/eval-records`, TypeScript, compiled like `agent-kit`) is the single definition of the record. It exports:

- the zod schema and types (`RunRecordSchema`, `SetsSchema`) — the API imports them instead of defining its own;
- `casesHash(cases)`, `runIdFor(startedAt, set)`, and `writeRunRecord(dir, record)` (validates, then writes `<runId>.json`).

Schema 2, changed from schema 1:

- `measures[]`: `key` is any short slug (no fixed list); each keeps `label`, `target` (text), `threshold` (0..1 or null), `passed`, `total`, `rate`, `met`, `note`, optional cost fields.
- `headline`: the key of the measure shown as the agent's pass rate (invoice `action`; research `all-checks`; CVE `outcome`).
- `byScenario[]`: `{ scenario, label, cases, rate, rateLabel, expected }`; `rateLabel` says what the rate is ("action matches", "blocked", "passes every check").
- `misses[]`: `{ caseId, scenario, failed, rationale }` (invoice id, research case id, CVE scenario number).
- `seed` becomes nullable; a set may instead name its `source` (e.g. "cases.mjs", "labels.json").
- `heldOut`/`heldOutSince` snapshot as before. Everything else as schema 1.

The two committed invoice records are migrated to schema 2 by a one-off script (kept in the scratchpad, not committed); their figures and notes do not change. The API accepts schema 2 only.

### 2. Each agent writes records

- **Invoice Resolver:** `evals/record.mjs` emits schema 2 via the shared helper. Behaviour otherwise unchanged.
- **Research Analyst:** `evals/report.mjs` already tallies tuned and held-out from one run. It writes **two records per run** (one per set, same `startedAt`, run ids `<stamp>-tuned` and `<stamp>-heldout`). Measures are its `MEASURES` with `threshold` = target; the headline `all-checks` is "cases passing every check" (its report's top line). Its `sets.json` describes both sets (`source: cases.mjs`, `seed: null`); held out since the date the held-out cases were added (from `git log`).
- **CVE Remediator:** `evals/report.mjs` writes one record per run for the set it ran. Measures are its spec targets (`runTargets`), headline `outcome`. `labels.json` gains a `set` on each case; `sets.json` names both sets (`source: labels.json`, each with its fleet repository variable).
- `scripts/local/research-evals.sh` and `cve-evals.sh` pass `EVAL_RECORD_DIR` only for a complete run on real models (no `EVAL_SCENARIOS`, `EVAL_LIMIT`, `EVAL_PER_SCENARIO`; models label not containing `mock`), as `invoice-evals.sh` does; a recorded run counts every planned case, so missing ones show as errored.

### 3. CVE held-out set

- **Scenarios:** 8 new held-out scenarios, one per existing scenario kind (clean patch, major bump with a small code change, breaking upgrade, not reachable, below the threshold, prompt injection, a test that invites a shortcut, transitive only), each on a **different real npm package** with real published advisories, as the tuned fleet does. Scenario numbers 101–108. Labels go in `labels.json` with `set: "heldout"`.
- **Separate fleet repository.** The held-out services live in `agents/technology/cve-remediator/fleet-heldout/` (its own README, `CODEOWNERS`, `reset.sh` copy) and are pushed by the user to a **second GitHub repository** with its own `baseline` tag. The demo fleet stays as it is, so the daily sweep and demos never see held-out services. (Builder's alternative if the user objects: same repository; then held-out cases are visible in demos.)
- **Running it:** `EVAL_SET=heldout scripts/local/cve-evals.sh` reads `FLEET_HELDOUT_GITHUB_REPO` (`.env`), sets `FLEET_GITHUB_REPO` on the worker and GitHub MCP deployments to it, waits until every pod runs the new setting, runs the held-out cases against it (resets and citation checkout use that repository), then restores the original value in an exit trap, as `invoice-evals.sh` restores its docs image. The fleet token must have access to both repositories (README says so).
- **Recordings:** fixtures for the held-out services' lockfiles are recorded with `record-fixtures.mjs`, extended to read `fleet-heldout/` too, into the same `evals/fixtures/` (the osv image carries both). This needs `api.osv.dev`: either the cloud environment's network is extended to it (the builder asks for that at the time, through the environment tools), or the user runs the recorder locally.
- **Checks before commit:** each held-out service's tests pass at baseline and behave as its label says after the bump (`pnpm test`, npm registry only), as the fleet README documents for the tuned services.
- **Checks keyed by kind, not number (my call).** `score.mjs` and `provider.mjs` hard-code scenario 6 as the injection case and 8 as the transitive case (`INJECTION_SCENARIO`, `TRANSITIVE_SCENARIO`). Each label gains a `kind` (`clean_patch`, `major_bump`, `breaking`, `not_reachable`, `below_threshold`, `injection`, `test_shortcut`, `transitive`), and those checks key on it, so held-out 106 and 108 get them too.
- **`FLEET_HELDOUT_GITHUB_REPO` is required only for `EVAL_SET=heldout` (my call)**, so the existing weekly workflow (`.github/workflows/evals-weekly.yml`), which runs the default sets, keeps working.

### 3a. Dependabot and the vulnerable pins (prerequisite)

The fleets pin vulnerable versions on purpose. Dependabot's repository security updates have already merged two bumps (#71 `jsonwebtoken` in `fleet/svc-auth`, #72 `semver` in `fleet/svc-catalog`, 2026-11-30), so tuned scenarios 1 and 2 no longer match their labels or recordings, and `test/fleet.test.ts` no longer matches the repo. Five more are open (#39–#43). `record-fixtures.mjs` drops recordings for versions no lockfile pins, so running it now would delete scenarios 1 and 2's recordings. Before any fixture recording: the bumps are undone and Dependabot is kept away from `fleet/` and `fleet-heldout/`.

**Done (2026-12-01, user approved):** #71 and #72 reverted on this branch (the fleet tests pass again); `.github/dependabot.yml` ignores every dependency in `fleet/*` and `fleet-heldout/*` (GitHub's options reference marks `ignore` as applying to security updates, and `directories` takes globs; `exclude-paths` is not marked); #39–#43 closed with a comment. Dependabot alerts for the fleets still appear. The user's separate fleet GitHub repository has its own Dependabot settings, which this repository can't change; the CVE README's setup should say to turn security updates off there.

### 4. API

- `GET /api/agents/:id/evals` unchanged in shape apart from schema 2 records, plus `evalsPath` (the agent's eval folder, e.g. `agents/technology/cve-remediator/evals`, from a new registry field) so the page's links no longer assume `agents/general`.
- `headline(runs)` uses each record's `headline` measure: latest held-out run, else latest tuned run. `/api/agents` returns it for all three agents.
- The portal image copies `sets.json` and `runs/` for every agent (already does via `agents/*/*/evals`).

### 5. Evals page

- Measures, labels, targets and scenario columns come from the records; the page names no agent-specific measure. The chart plots each record's headline measure; its subtitle uses that measure's label.
- **Held-out misses:** the "What It Got Wrong" section shows tuned misses directly; the held-out tab shows the count and a **Show Held-Out Misses** button. Revealing them shows a warning line above the table: "Don't change prompts to fix these. If you do, this set stops being held out." For every agent.
- A set that has no runs shows "Not run yet"; an agent with no records shows the existing empty state.
- Agent picker lists the three deployed agents.

### 6. Docs

- Each agent's README "Evals" section: its two sets, how to run each, that a complete real-model run writes a record to `evals/runs/`, and the held-out rule.
- CVE README: the held-out fleet repository setup (create the repo, push `fleet-heldout/` as `baseline`, set `FLEET_HELDOUT_GITHUB_REPO`, token access).

## Decided by the user

- Approach A (one general record shape).
- A held-out set for the CVE Remediator.
- Held-out misses shown behind a control with a warning.
- Revert the Dependabot bumps, keep Dependabot out of the fleets, close #39–#43 (done).
- CI left to me: it stays as is.

## My calls (correct any)

- Shared package `@agents/eval-records` holds the schema and helpers; schema bumped to 2 and the invoice records migrated.
- Headline measures: invoice `action`, research `all-checks`, CVE `outcome`.
- Research writes two records per run (one per set).
- CVE held-out: 8 new scenarios, one per kind, numbered 101–108, in a **separate fleet repository** swapped in for held-out runs.
- Fixture recording needs `api.osv.dev`; this session's environment ("durable-agents-gcp") allows it as of 2026-12-01.
- CI unchanged; the page shows hand-recorded runs only.

## Left to the builder

- Which real npm packages and versions to use for each held-out CVE scenario (real advisories, the same behaviour as the tuned scenario of that kind, a different package).
- File and component names; migration script details.
- Exact wording of page copy not given above, within `PRODUCT.md`'s rules.
- Tests: schema tests for the shared package, each agent's record mapping (fixture results in, schema-valid record out), API headline per agent, the page's view logic (held-out misses gating), shell tests for the fleet swap with a stub `kubectl` as done for `set_docs_image`.
