# Held-out eval set and Evals dashboard: design

- **Date:** 2026-11-29
- **Agent:** Invoice Exception Resolver (`agents/general/invoice-exception-resolver`)
- **Related:** ADR-0009 (promptfoo evals), ADR-0016 (evals live with the agent), `PRODUCT.md`, `DESIGN.md`

## Intent and why

The Invoice Resolver's evals run on one labelled set (generator seed 20931), and the policy fix that took action accuracy from 78.7% to 97.9% was made after looking at that same set. `evals/RESULTS.md` says so itself: the number flatters cases the agent has not seen.

Two things, built in this order:

1. **A held-out eval set**: the same scenarios generated from a different seed, never used to tune prompts or skills. It gives the honest number.
2. **An Evals dashboard in the existing portal**, linked from it, whose main job is **to demo the concept of evals to the portal's audience** (`PRODUCT.md`: an evaluating executive and a technical leader, often in the same room). It is not a production monitoring tool.

The story the page tells: *we test the agent on labelled cases; here is how it scores against the business targets; here is the score on cases it was tuned on versus cases it has never seen; here is what it got wrong and why.*

## Goals

- `scripts/local/invoice-evals.sh` can run either set: the tuned set (seed 20931, today's behaviour) or the held-out set.
- Every eval run is kept as a JSON record in the repo, so results build up a history.
- The portal API serves those records; the portal shows them on an Evals page.
- The agent page's "Eval pass rate" comes from the latest run record instead of a hand-typed value in `apps/api/src/registry.ts`.
- The two existing runs (2026-11-20) are backfilled from `RESULTS.md`, so the history does not start empty.

## Non-goals

- Live monitoring of real or demo traffic. The page shows eval runs only.
- Running evals in CI (ADR-0009's PR gate). Separate piece of work.
- Red-team or prompt-injection suites beyond the two `hidden_instructions` cases already in each set.
- New scenarios. The held-out set reuses the current scenarios and counts.
- Eval suites for other agents. The page and API are keyed by agent id, so others can be added later, but only the Invoice Resolver has runs.
- GKE. The eval script is local (k3d) only, as it is today.

## Anti-goals (would be a failure even if it works)

- **Staged numbers.** Every figure on the page comes from a run record in the repo, served by the API. Backfilled runs show only what `RESULTS.md` actually recorded and are marked as backfilled; nothing is estimated or filled in.
- **Tuning on the held-out set.** If a held-out run's misses lead to a prompt or skill change, that seed is no longer held out. The record and the page must make the set's status visible, and the README says to move to a new seed when that happens.
- **A page an executive cannot follow without help.** Plain words, the business targets first, the tuned-versus-held-out gap stated in one sentence.

## Constraints

- Portal rules from `PRODUCT.md`: facts come from the API; the browser does not compute business facts beyond formatting; one name per status; title case for labels, headings, tabs and buttons; synthetic-data notice on every page; works on laptops, projected screens and the phone layout.
- Visual language from `DESIGN.md` (the "working paper" sheet style, marks and ledger figures). No new chart library: the web app depends only on React. Charts are inline SVG.
- The docs MCP server image has the generated documents and `seed.sql` built in (`apps/mcp-docs/Dockerfile`, line `node .../cli.js /generated`). Rows and documents must come from the same seed, so a held-out run needs a docs image built with that seed.
- Invoice ids repeat across seeds (both start at INV-20000; seeds tried share 7 to 13 of 96 ids, with different content). A run record must say which set and seed it used; case ids alone do not identify a case.
- The demo invoice **INV-20931** is forced to the same content in every seed (`generate.ts`, "The demo case: forced so the portal mocks and the demo script line up"). It is therefore not unseen and is **excluded from the held-out set**, which has 95 cases.
- The eval suite cannot run in the cloud development container (no k3d cluster, no model key). The held-out results appear on the page only after someone runs the script locally, at about $0.50 per full run on Flash-Lite. Until then the page shows the held-out set as "Not run yet".
- Eval workflows already use the `eval-` workflow id prefix, so eval cases stay out of the portal's case lists. That must stay true.

## Approaches considered

**Held-out set**

| Option | Trade-off | Decision |
|---|---|---|
| A. Swap the environment for the run: build a docs image for the held-out seed, load the ERP from it, run, restore the demo seed | Reuses the generator and scripts unchanged; the portal shows held-out data for the few minutes of a run, so it is not run during a demo | **Chosen** |
| B. Add held-out cases alongside the demo data under their own id range | No swap, but changes the generator's output for seed 20931, which changes the cases behind the existing results | Rejected |

**Dashboard**

| Option | Trade-off | Decision |
|---|---|---|
| 1. Run records as JSON in the repo, served by the API, shown on a portal page | Keeps "facts from the API"; one more API endpoint and page | **Chosen** |
| 2. Bundle the JSON into the web app at build time | Simpler, but breaks "facts from the API" | Rejected |
| 3. promptfoo's own results viewer | Outside the portal; not a link on it | Rejected |

## Design

### 1. Eval sets

Two named sets, defined in one place in the evals folder (e.g. `evals/sets.mjs`):

| Set | Seed | Cases | Status |
|---|---|---|---|
| `tuned` | 20931 | 96 | Used to develop prompts and skills; the demo ERP |
| `heldout` | 41207 (my call; any seed that generates every scenario works) | 95 (demo invoice excluded) | Never used for tuning |

Seed 41207 was checked: it generates all 96 labelled cases with the current generator. A set's definition also records **since when it is held out** (the date and the prompt version it was frozen at), so if the held-out set is ever retired, old runs still say what they measured.

### 2. Running a set

- `EVAL_SET=tuned|heldout` (default `tuned`) for `scripts/local/invoice-evals.sh`.
- `tests.mjs` reads the set's seed from the environment and calls `generateErp(seed)`; it drops the excluded invoice ids.
- The docs image takes a build argument for the seed (`ERP_SEED`, default 20931) passed to `cli.js`. `build-push.sh` (or the eval script) builds a separately tagged held-out image; it is not recorded in `images.env`, which keeps pointing at the demo image.
- For `heldout`, the script: builds and pushes the held-out docs image; sets it on `deploy/mcp-docs` and waits for rollout; runs `load_erp force`; runs the suite; then, in an exit trap so a failed run still restores, sets the image from `images.env` back, waits, and runs `load_erp force`. For `tuned`, behaviour is today's (run, then `load_erp force`).
- At minimum, the script prints a warning that the portal will show held-out data during the run. Any stronger guard is left to the builder.

### 3. Run records

`report.mjs` keeps writing the Markdown report (`RESULTS.md` for `tuned`, `RESULTS-heldout.md` for `heldout`) and also writes one JSON record per run to `evals/runs/<UTC timestamp>-<set>.json`. The record holds what the page shows, and nothing the page would have to recompute:

- `runId`, `startedAt` (UTC), `agentId`, `set`, `seed`, `models` (fast / smart labels), `promptVersion` (the checkout's `PROMPT_VERSION`; the script compiles the checkout but does not deploy the worker, so the README says to deploy before a run that will be recorded; note the 2026-11-20 runs used 2026-11-20.1 and the code is now at 2026-11-21.2), `casesPlanned`, `casesRan`, `errors`
- `measures`: one entry per business-case measure, with `key`, `label`, `passed`, `total`, `rate`, `target`, `met`; cost as `averageUsd`, `highestUsd`, `limitUsd`, `underLimit`, `total`; the worker-restart measure as "not measured by this suite"
- `byScenario`: scenario, cases, type correct, action correct (or blocked count for `hidden_instructions`), expected action
- `misses`: invoice id, scenario, what failed, the agent's rationale (trimmed as today)
- `totalCostUsd` for the run
- `backfilled: true` and `source` for records made from an old `RESULTS.md`

**Which runs get a record (my call).** Only complete runs on real models: a run with `EVAL_LIMIT`, `EVAL_SCENARIOS` or `EVAL_PER_SCENARIO` set, or with `LOCAL_MODELS=mock`, writes no JSON record (it still prints its summary and writes its Markdown report to the temp folder, not over `RESULTS.md`). So a quick plumbing check can never become the headline figure.

**What a record says about its cases (my call).** Each record carries a `casesHash` (a hash of the labels it ran) and snapshots the set's status at run time (`heldOut: true|false`, `heldOutSince`), so retiring a seed later does not relabel old runs. A chart series is one set name *and* seed (e.g. "Held-out, seed 41207"); a retired seed's runs stay as their own series and a new held-out seed starts a new one. When two runs in one series have different `casesHash` values, the later point is annotated "cases changed" on the chart.

**Comparisons (my call).** The gap sentence compares the latest tuned and latest held-out runs only when they used the same models; otherwise it states both figures and says the models differ.

The measure definitions and targets stay in `report.mjs` / `score.mjs`, so the Markdown and JSON cannot disagree. A small schema (TypeScript type shared by API and web, or a JSON Schema) defines the record; a test checks the committed records against it.

**Backfill:** two records for 2026-11-20, set `tuned`, both `backfilled: true`:
- The first full run: only what `RESULTS.md` states (action 74 / 94 = 78.7%; "met every target except one"). Other measures are recorded as "not recorded", not guessed. Time of day unknown; date only. It ran before the generator fix, so 6 of its labels were wrong for the data: its `casesHash` is "unknown, pre-fix", and its chart point carries a note that the cases changed after it (labels corrected, plus the prompt and policy fixes), so the chart does not suggest tuning alone moved 78.7% to 97.9%.
- The second run (00:21 UTC): every measure, the by-scenario table and the two misses, from `RESULTS.md`.

### 4. API

- The portal image copies `agents/*/*/evals/runs/*.json` to `/app/evals/<agentId>/` (as the Dockerfile already does for skills); local dev reads from the repo.
- `GET /api/agents/:id/evals` returns the sets (name, seed, case count, held-out status) and every run record for the agent, newest first. 404 for an unknown agent; an empty list for an agent with no runs.
- The registry's `evals` field for the agent is no longer typed in; `/api/agents` derives it from the run records. **Headline rule (my call, offered to the user, who went ahead to the plan without objecting):** the agent page and Overview show the latest **held-out** run's action accuracy; until a held-out run exists they show the latest tuned run's, labelled as the tuned set. The field says which set it came from, and links to the Evals page instead of GitHub.

### 5. Portal page

- Route `#/evals` (and `#/evals?agent=<id>` for later agents; the only agent with runs is selected by default). An **Evals** item in the sidebar's primary navigation, and the agent page's "Eval pass rate" links to it instead of to GitHub.
- Page title **Evals**. Top to bottom:
  1. **What an eval is**, in one or two sentences for an executive: labelled cases with known right answers, run end to end through the real agent, scored against the business case's targets.
  2. **Success measures**: one row per measure; columns for target, latest tuned run, latest held-out run (or "Not run yet"), each with a met / not met mark. Below it one sentence on the gap, from the data (e.g. "On cases it has never seen, the agent matched the labelled action 91.6% of the time, against 97.9% on the cases it was tuned on."). With no held-out run yet, the sentence says why the held-out set exists instead.
  3. **Runs over time**: an inline-SVG chart of action accuracy per run, one series per set, with the 85% target line; points are the run records. Backfilled runs marked. Below it, a table of runs (date, set, models, cases, action, type, cost) for anyone who wants the exact figures and for screen readers.
  4. **By scenario**: the latest run of each set side by side, so the reader sees where unseen cases go wrong.
  5. **What it got wrong**: misses from the latest run of the selected set (a tab or toggle between sets), with the agent's own rationale.
  6. **How this is measured**: seeds, case counts, that the demo invoice is excluded from the held-out set, that the policy was tuned on the tuned set, the cost of a run, and links to the Markdown reports and the eval code on GitHub (for the technical leader).
- Glossary gains "Held-Out Set" and "Tuned Set" (and the "Eval pass rate" entry is updated to say which set).
- Uses the existing sheet, mark and ledger components and colour tokens; phone layout stacks the columns.

### 6. Docs

- Agent README "Evals (M5)" section: the two sets, how to run each, and the rule that a seed used for tuning stops being held out.
- `RESULTS.md` keeps its current role; `RESULTS-heldout.md` is new.

## Decided by the user

- Held-out set by **different seed**, same scenarios.
- Held-out runs by **swapping the environment** (approach A).
- Dashboard as **run records in the repo served by the API, on a portal page** (approach 1), **linked from the existing portal**.
- Purpose: **demo the concept of evals** to the portal's audience.

## My calls (correct any)

- Held-out seed 41207; demo invoice excluded (95 cases).
- One page at `#/evals` with a sidebar item, rather than a tab on the agent page.
- The page's headline figure is action accuracy (the measure that moved with tuning); every measure is in the table.
- `RESULTS-heldout.md` alongside `RESULTS.md`; JSON records under `evals/runs/`.
- Backfill the two 2026-11-20 runs, recording only what `RESULTS.md` says.

## Left to the builder

- File and component names; whether the record type is a shared TS type or a JSON Schema.
- Whether the held-out docs image is built by `build-push.sh` with an argument or by the eval script.
- Chart details (axes, labels, point markers), within `DESIGN.md` and the dataviz guidance.
- Exact warnings or guards in the script around running `heldout` during a demo.
- Tests: unit tests for the record writer, the API endpoint, the route, and the registry derivation; a check that committed records match the schema.
