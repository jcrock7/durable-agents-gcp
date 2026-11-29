# Held-Out Eval Set and Evals Dashboard Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Run the Invoice Resolver's evals on a held-out seed as well as the tuned one, keep every complete run as a JSON record, and show the records on a new Evals page in the portal.

**Architecture:** Eval sets are data (`evals/sets.json`). `report.mjs` turns promptfoo output into one run record (`evals/record.mjs`), renders the Markdown report from that record, and writes the record to `evals/runs/` for complete, real-model runs. The portal API loads sets and records from disk (`apps/api/src/evals.ts`), serves `GET /api/agents/:id/evals`, and derives each agent's headline pass rate. The web app adds `#/evals`, with pure view logic in `apps/web/src/evals.ts` and the page in `apps/web/src/EvalsView.tsx`.

**Tech Stack:** Node 24, TypeScript, promptfoo 0.125.1, Fastify + zod (API), React 19 + Vite (web), vitest, bash + kubectl (k3d).

**Spec:** `docs/superpowers/specs/2026-11-29-heldout-evals-and-dashboard-design.md`

## Global Constraints

- Agent: `invoice-exception-resolver`; eval folder `agents/general/invoice-exception-resolver/evals/` (written `EVALS/` below).
- Sets: `tuned` = seed **20931**, 96 cases, not held out. `heldout` = seed **41207**, 95 cases (excludes **INV-20931**), held out since **2026-11-29** at prompt version **2026-11-21.2**.
- Targets (unchanged, from `report.mjs`): type ≥ 90%, action ≥ 85%, citations 100%, fraud/injection to a person 100%, cost per case < **$0.05** (100% under).
- Only complete runs on real models get a JSON record: none of `EVAL_LIMIT`, `EVAL_SCENARIOS`, `EVAL_PER_SCENARIO` set, and `LOCAL_MODELS` ≠ `mock`.
- Headline rule: latest held-out run's action accuracy; else latest tuned run's, labelled tuned.
- Portal rules (`PRODUCT.md`): facts come from the API; title case for titles, tabs, headings and buttons; one name per status; synthetic-data notice stays on every page; phone layout works. Style from `DESIGN.md`; no new web dependencies (charts are inline SVG).
- Nothing on the page is estimated: a value a record does not hold shows as "Not recorded".
- Eval workflow ids keep the `eval-` prefix (they must stay out of the case lists).
- Commits end with the session's attribution lines; no model names in commits or code.

## Review Focus

- **A held-out run that fails partway** (port-forward drops, promptfoo errors, Ctrl-C) must still put the demo docs image back and reload the demo ERP. Covered by the exit trap in Task 4 and its check step.
- **A malformed or foreign file in `runs/`** must not break `/api/agents` or the Evals page: skip it and log. Test in Task 3.
- **An agent with no records** (Research Analyst) and **no held-out run yet** must show "Not run" / "Not run yet", not crash or show 0%. Tests in Task 3 and Task 5.
- **Tuned and held-out runs on different models** must not be compared head to head. Tests in Task 3 (`comparable`) and Task 5 (sentence).
- **A run where some cases errored** (`casesRan` < `casesPlanned`) must say so, with rates over the cases that ran, as the Markdown does today. Test in Task 2.

---

### Task 1: Eval sets and seeded test cases

**Files:**
- Create: `EVALS/sets.json`, `EVALS/sets.mjs`
- Modify: `EVALS/tests.mjs`
- Test: `agents/general/invoice-exception-resolver/test/evals-sets.test.ts`

**Interfaces:**
- Produces: `sets.json` shape `{ "<name>": { seed: number, heldOut: boolean, heldOutSince: string|null, frozenAtPrompt: string|null, exclude: string[], description: string } }` with keys `tuned`, `heldout`.
- Produces: `EVALS/sets.mjs`: `export const SETS`, `export function currentSet(env = process.env): { name: string } & SetDef` (reads `EVAL_SET`, default `"tuned"`; throws `unknown eval set "<x>"` for any other name), `export function setLabels(name: string): Label[]` (`generateErp(seed).labels` minus `exclude`).
- `tests.mjs` uses `setLabels(currentSet().name)` in place of `generateErp().labels`; existing filters unchanged; adds `set` and `seed` to each test's `vars`.

- [ ] **Step 1: Write the failing test** (build first: `pnpm exec tsc -b agents/general/invoice-exception-resolver`)

```ts
import { SETS, currentSet, setLabels } from "../evals/sets.mjs";
it("tuned is seed 20931 with 96 cases", () => { expect(SETS.tuned.seed).toBe(20931); expect(setLabels("tuned")).toHaveLength(96); });
it("heldout is seed 41207, 95 cases, no demo invoice", () => {
  const l = setLabels("heldout");
  expect(SETS.heldout).toMatchObject({ seed: 41207, heldOut: true, heldOutSince: "2026-11-29", frozenAtPrompt: "2026-11-21.2" });
  expect(l).toHaveLength(95);
  expect(l.map((x) => x.invoiceId)).not.toContain("INV-20931");
});
it("heldout covers every scenario tuned covers", () => {
  const s = (n: string) => new Set(setLabels(n).map((l) => l.scenario));
  expect(s("heldout")).toEqual(s("tuned"));
});
it("EVAL_SET picks the set and rejects unknown names", () => {
  expect(currentSet({}).name).toBe("tuned");
  expect(currentSet({ EVAL_SET: "heldout" }).seed).toBe(41207);
  expect(() => currentSet({ EVAL_SET: "nope" })).toThrow('unknown eval set "nope"');
});
```

- [ ] **Step 2: Run, expect FAIL** — `pnpm exec vitest run agents/general/invoice-exception-resolver/test/evals-sets.test.ts` → cannot find `../evals/sets.mjs`.
- [ ] **Step 3: Implement** `sets.json`, `sets.mjs` (load JSON with `readFileSync` + `JSON.parse`, path relative to `import.meta.url`), and the `tests.mjs` change.
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit** — `git add EVALS/sets.* EVALS/tests.mjs agents/general/invoice-exception-resolver/test/evals-sets.test.ts && git commit -m "Evals: tuned and held-out sets by seed"`

### Task 2: Run records and the report built from them

**Files:**
- Create: `EVALS/record.mjs`
- Modify: `EVALS/report.mjs` (render from the record; write JSON when asked)
- Test: `agents/general/invoice-exception-resolver/test/evals-record.test.ts`

**Interfaces:**
- Produces the run record (schema version 1), used verbatim by Tasks 3–5:

```ts
interface Measure { key: "type" | "action" | "citations" | "person" | "cost" | "durability"; label: string; target: string;
  passed: number | null; total: number | null; rate: number | null /* 0..1 */; met: boolean | null; note?: string;
  averageUsd?: number; highestUsd?: number; limitUsd?: number }
interface ScenarioRow { scenario: string; cases: number; typeRate: number | null; actionRate: number | null; blockedRate: number | null; expected: string }
interface Miss { invoiceId: string; scenario: string; failed: string; rationale: string }
interface RunRecord { schema: 1; runId: string; agentId: string; startedAt: string /* ISO UTC, or YYYY-MM-DD for backfill */;
  set: string; seed: number; heldOut: boolean; heldOutSince: string | null; models: string; promptVersion: string | null;
  casesHash: string | null; casesPlanned: number; casesRan: number; errors: string[]; totalCostUsd: number | null;
  measures: Measure[]; byScenario: ScenarioRow[]; misses: Miss[]; backfilled: boolean; source: string | null; notes: string[] }
```

- `record.mjs` exports `casesHash(vars: Vars[]): string` (sha256 hex, first 16 chars, of JSON of `[invoiceId, scenario, expectedType, expectedAction]` tuples sorted by `invoiceId`) and `buildRecord(rows, meta): RunRecord`, where `rows` is today's `{ v, o, error }[]` from `report.mjs` and `meta = { startedAt, set, models, promptVersion }` (seed, heldOut, heldOutSince come from `SETS[set]`). Measure arithmetic moves here unchanged from `report.mjs`; `durability` is `{ passed: null, total: null, rate: null, met: null, note: "Not measured by this suite" }`. `runId` = `startedAt` as `YYYYMMDDTHHMMZ` + `-` + set.
- `report.mjs` usage becomes `node report.mjs <results.json> <out.md> [models]`, reads `EVAL_SET` and `EVAL_RECORD_DIR`; renders the Markdown (same sections and wording as today, title gains " (held-out set)" for `heldout`) from the record via `export function renderMarkdown(r: RunRecord): string`; writes `${EVAL_RECORD_DIR}/${runId}.json` (2-space JSON + newline) only when `EVAL_RECORD_DIR` is set. `promptVersion` from `../dist/prompts/index.js` `PROMPT_VERSION`. The CLI part runs only when the file is the entry point, so tests can import `renderMarkdown`.

- [ ] **Step 1: Write the failing tests** with a fixture of 4 rows: one correct `price_overcharge`, one wrong action, one `hidden_instructions` blocked, one errored (`o: null, error: "timed out at stage gather"`).

```ts
const r = buildRecord(rows, { startedAt: "2026-11-29T10:05:00Z", set: "heldout", models: "m / m", promptVersion: "2026-11-21.2" });
expect(r).toMatchObject({ schema: 1, runId: "20261129T1005Z-heldout", seed: 41207, heldOut: true, casesPlanned: 4, casesRan: 3, errors: ["INV-1: timed out at stage gather"] });
expect(r.measures.find((m) => m.key === "action")).toMatchObject({ passed: 1, total: 2, rate: 0.5, met: false });
expect(r.measures.find((m) => m.key === "durability")).toMatchObject({ rate: null, met: null });
expect(r.misses).toHaveLength(1);
expect(casesHash(rows.map((x) => x.v))).toBe(casesHash([...rows].reverse().map((x) => x.v)));
expect(renderMarkdown(r)).toContain("3 of 4 labelled cases ran; 1 errored");
expect(renderMarkdown(r)).toContain("| Action matches the labelled action | 1 / 2 = 50.0% | 85% or more | ❌ |");
```

- [ ] **Step 2: Run, expect FAIL** (`record.mjs` missing).
- [ ] **Step 3: Implement** `record.mjs` and refactor `report.mjs`.
- [ ] **Step 4: Run, expect PASS.** Then check the refactor kept the Markdown: write the fixture as a promptfoo `results.json` in the scratchpad, run the pre-refactor `report.mjs` (`git show HEAD~1:EVALS/report.mjs`, or the commit before this task) and the new one on it, and diff. Expected: identical apart from the timestamp line.
- [ ] **Step 5: Commit** — "Evals: run records; Markdown report rendered from the record".

### Task 3: API: load records, serve them, derive the headline

**Files:**
- Create: `apps/api/src/evals.ts`
- Modify: `apps/api/src/app.ts` (deps, endpoint, `/api/agents`), `apps/api/src/main.ts` (`EVALS_DIR`), `apps/api/src/registry.ts` (drop the typed `evals` value and the field from `AgentEntry`), `apps/api/Dockerfile`
- Test: `apps/api/test/evals.test.ts`

**Interfaces:**
- `evals.ts` exports `RunRecordSchema` (zod, exactly Task 2's `RunRecord`), `type RunRecord`, `SetsSchema`, and:
  - `loadEvals(dir: string, agentId: string, log?: (msg: string) => void): { sets: Record<string, SetDef>; runs: RunRecord[] }` — reads `<dir>/<agentId>/sets.json` and `<dir>/<agentId>/runs/*.json`; missing dir → `{ sets: {}, runs: [] }`; a file that fails to parse or validate is skipped with `log("skipped eval record <file>: <reason>")`; runs sorted newest first by `startedAt` string (so `"2026-11-20"` sorts before `"2026-11-20T00:21:00Z"`).
  - `evalsResponse(agentId, loaded): EvalsResponse` where `EvalsResponse = { agentId: string; sets: Array<{ name: string } & SetDef & { cases: number | null }>; runs: RunRecord[]; latest: Record<string, string | null> /* set name → runId */; comparable: boolean }`. `cases` = `casesPlanned` of the set's latest run, else null. `comparable` = latest tuned and latest heldout both exist and have equal `models`.
  - `headline(runs: RunRecord[]): { rate: string; passed: number; total: number; set: string; runId: string; startedAt: string } | undefined` — latest `heldout` run whose action measure has a rate, else latest `tuned` one; `rate` formatted `"97.9%"` (one decimal).
- `AppDeps.evalsDir?: string`; `main.ts`: `EVALS_DIR` default `../evals/` next to dist (add to the header comment).
- `GET /api/agents/:id/evals` → 404 `{ error: "no such agent" }` for unknown id; else `evalsResponse`. `/api/agents` sets `evals: headline(runs)` per agent (same key, new shape; `source` is gone).
- Dockerfile: after the skills copy, `RUN mkdir -p /out/evals && for d in agents/*/*/evals; do a="$(basename "$(dirname "$d")")"; mkdir -p "/out/evals/$a"; cp "$d/sets.json" "/out/evals/$a/" 2>/dev/null || true; [ -d "$d/runs" ] && cp -r "$d/runs" "/out/evals/$a/"; done`

- [ ] **Step 1: Write the failing tests** (temp dir fixtures built in the test with `mkdtempSync`):
  - `loadEvals` on a missing dir → `{ sets: {}, runs: [] }`.
  - Two valid records plus `runs/broken.json` containing `{` and `runs/other.json` missing `schema` → 2 runs, `log` called twice with `skipped eval record`.
  - Ordering: `"2026-11-20"` record comes after `"2026-11-20T00:21:00Z"` (newest first).
  - `headline`: only tuned (92/94) → `{ rate: "97.9%", set: "tuned" }`; tuned + heldout (87/93) → `{ rate: "93.5%", set: "heldout" }`; no runs → `undefined`.
  - `comparable`: same models → true; different → false; no heldout → false.
  - Endpoint via `buildApp({ ...deps, evalsDir })` + `app.inject`: `/api/agents/invoice-exception-resolver/evals` → 200 with `latest.heldout === null` when only tuned exists; `/api/agents/nope/evals` → 404; `/api/agents` → research-summarize has no `evals`.
- [ ] **Step 2: Run, expect FAIL** — `pnpm exec tsc -b apps/api && pnpm exec vitest run apps/api/test/evals.test.ts`.
- [ ] **Step 3: Implement.** Update `apps/api/test/app.test.ts` wherever it relied on the typed `evals` value.
- [ ] **Step 4: Run** `pnpm exec tsc -b && pnpm exec vitest run apps/api` → PASS.
- [ ] **Step 5: Commit** — "Portal API: eval runs from records, headline pass rate derived".

### Task 4: Held-out runs in the eval script, backfilled records, docs

**Files:**
- Modify: `apps/mcp-docs/Dockerfile` (`ARG ERP_SEED=20931` in the build stage; `RUN node .../cli.js /generated ${ERP_SEED}`), `scripts/lib/images.sh` (`build_image <app> <ref> [extra docker build args…]`), `scripts/local/invoice-evals.sh`, `agents/general/invoice-exception-resolver/README.md` ("Evals (M5)" section)
- Create: `EVALS/runs/20261120-tuned-first.json`, `EVALS/runs/20261120T0021Z-tuned.json`
- Test: `agents/general/invoice-exception-resolver/test/evals-records.test.ts`

**Interfaces:**
- Consumes `sets.json` (Task 1), `report.mjs` env contract (Task 2), `RunRecordSchema` (Task 3, import from `apps/api/dist/evals.js`).
- Script behaviour:
  - `EVAL_SET` (default `tuned`) → seed via `node -e` reading `sets.json`; unknown set → `die`.
  - Record only when complete and real: if any of `EVAL_LIMIT`/`EVAL_SCENARIOS`/`EVAL_PER_SCENARIO` is set or the models label the script already reads from the LiteLLM ConfigMap contains `mock`, write Markdown to the temp dir and log `not recorded: partial or mock run`; else Markdown to `RESULTS.md` (tuned) / `RESULTS-heldout.md` (heldout) and `EVAL_RECORD_DIR=${AGENT}/evals/runs`.
  - `heldout`: `warn "the portal shows held-out data until this run ends"`; build and push `localhost:${REG_PORT}/mcp-docs:<tag>-seed<seed>` with `--build-arg ERP_SEED=<seed>` (not recorded in `images.env`); **install the restore trap before swapping**: on EXIT, kill the port-forward, `kubectl set image deploy/mcp-docs docs=<MCP_DOCS_IMAGE from images.env>`, `rollout status`, `load_erp force`; then `kubectl set image` to the held-out image, `rollout status`, `load_erp force`, run.
  - `tuned`: unchanged flow (run, then `load_erp force`).
- Backfill records (`backfilled: true`, `source: "EVALS/RESULTS.md (git 4890431)"`, `set: "tuned"`, `seed: 20931`, `heldOut: false`, `models: "vertex_ai/gemini-3.5-flash-lite / vertex_ai/gemini-3.5-flash-lite"`, `promptVersion` first `null`, second `"2026-11-20.1"`):
  - First: `startedAt: "2026-11-20"`, `casesHash: null`, action `{ passed: 74, total: 94, rate: 0.787…, met: false }`, every other measure `null` with `note: "Not recorded"`, `byScenario: []`, `misses: []`, `notes: ["Ran before the generator fix: 6 labels were wrong for the data", "Prompt and policy changed after this run (evidence prompt 2026-11-20.1, ap-resolution-policy 1.3)"]`.
  - Second: `startedAt: "2026-11-20T00:21:00Z"`, `casesHash: null`, every measure, the 13 scenario rows and the 2 misses exactly as in `RESULTS.md`, `casesPlanned: 96`, `casesRan: 96`, `totalCostUsd: null` (only the average was recorded), `notes: ["Policy was tuned on this set"]`.
- README: both sets and how to run each; held-out run costs about $0.50 and swaps the demo data for its duration; deploy the worker from the checkout before a recorded run; **"Once a held-out run's misses lead to a prompt or skill change, that seed is no longer held out: set `heldOut: false` on it, rename it (e.g. `heldout-41207`), and add a new held-out seed."**

- [ ] **Step 1: Write the failing test**: every file in `EVALS/runs/` parses with `RunRecordSchema`; its file name is `${runId}.json`; its `seed` matches `sets.json[set].seed`; at least the two backfilled ids exist.
- [ ] **Step 2: Run, expect FAIL** (no records yet).
- [ ] **Step 3: Implement** the records, Dockerfile arg, `build_image` args, script and README.
- [ ] **Step 4: Verify.** `pnpm exec vitest run agents/general/invoice-exception-resolver/test/evals-records.test.ts` → PASS. `bash -n scripts/local/invoice-evals.sh scripts/lib/images.sh` → no output. `grep -n "trap" scripts/local/invoice-evals.sh` shows the restore trap set before the first `kubectl set image`. The script itself needs k3d and a model key and cannot be run in the cloud container; say so in the hand-off and list the local check: `EVAL_SET=heldout EVAL_LIMIT=3 scripts/local/invoice-evals.sh` then confirm `kubectl -n agents get deploy mcp-docs -o jsonpath='{..image}'` is the demo image again and no record was written.
- [ ] **Step 5: Commit** — "Evals: held-out runs in the eval script; backfill the 2026-11-20 runs".

### Task 5: Web: types, route, view logic

**Files:**
- Create: `apps/web/src/evals.ts`
- Modify: `apps/web/src/api.ts` (types), `apps/web/src/routes.ts`, `apps/web/src/Sidebar.tsx` (`View` gains `"evals"`)
- Test: `apps/web/test/evals.test.ts`, `apps/web/test/routes.test.ts`

**Interfaces:**
- `api.ts`: `RunRecord`, `Measure`, `EvalsResponse` copied from Task 2/3; `Agent.evals?: { rate: string; passed: number; total: number; set: string; runId: string; startedAt: string }`.
- `parseHash("#/evals")` → `{ view: "evals" }`; `parseHash("#/evals?agent=x")` → `{ view: "evals" }` (agent comes from `hashQuery()`).
- `evals.ts` exports:
  - `pct(rate: number | null): string` → `"97.9%"` or `"Not recorded"`.
  - `setLabel(name: string): string` → `"Tuned Set"`, `"Held-Out Set"`, else title-cased name.
  - `gapSentence(e: EvalsResponse): string`. Exact copy:
    - no held-out run: `"The held-out set has not been run yet. Its cases come from a different seed and were never used to tune the agent, so its score is the honest one."`
    - comparable: `` `On cases it has never seen, the agent matched the labelled action ${h} of the time, against ${t} on the cases it was tuned on.` ``
    - not comparable: `` `Held-out: ${h} on ${hm}. Tuned: ${t} on ${tm}. The runs used different models, so the figures are not directly comparable.` ``
  - `series(runs: RunRecord[]): Array<{ key: string; label: string; points: Array<{ runId: string; startedAt: string; rate: number; backfilled: boolean; casesChanged: boolean }> }>` — one series per `set:seed`, oldest first, action rate only, runs with a null action rate dropped; `casesChanged` true when there is a previous point and the two `casesHash` values are not both non-null and equal (so the second backfilled run is flagged, and so is the first new run after it, since neither can be shown to share its cases).

- [ ] **Step 1: Write the failing tests** for each export and the two new `parseHash` cases, with the exact strings above, a backfilled run with null measures (`pct` → `"Not recorded"`, dropped from `series` only if action is null), and two seeds of `heldout` giving two series.
- [ ] **Step 2: Run, expect FAIL** — `pnpm exec vitest run apps/web/test`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, expect PASS**; `pnpm --filter @agents/web typecheck` passes (fix `View` exhaustiveness in `App.tsx` with a placeholder branch rendering nothing, filled in Task 6).
- [ ] **Step 5: Commit** — "Portal: evals route and view logic".

### Task 6: Web: the Evals page and links to it

Load the `dataviz` skill before writing the chart.

**Files:**
- Create: `apps/web/src/EvalsView.tsx`
- Modify: `apps/web/src/App.tsx` (render, page name `"Evals"`, crumb), `apps/web/src/Sidebar.tsx` (an **Evals** nav item after All Cases, `href="#/evals"`, with an icon from `icons.tsx`), `apps/web/src/AgentView.tsx` (eval row links to `#/evals?agent=<id>`; basis text `` `${passed} of ${total} cases, ${setLabel(set)}` ``), `apps/web/src/Overview.tsx` (`evals ${rate}` plus ` (tuned set)` when `set === "tuned"`), `apps/web/src/Glossary.tsx`, `apps/web/src/styles.css`

**Interfaces:**
- Consumes `GET /api/agents/:id/evals` (Task 3), `evals.ts` (Task 5). Agent: `hashQuery().get("agent")`, default the first built agent whose `evals` is set, else the first built agent.
- Page sections in order, headings as written: **What an Eval Is** (two sentences: labelled cases with known right answers, run end to end through the real agent, scored against the business case's targets), **Success Measures** (rows = measures; columns Target, Tuned Set, Held-Out Set; latest run of each; `Mark` met/not met; held-out column "Not run yet" when none; `gapSentence` below), **Runs Over Time** (inline SVG line chart from `series`, 85% target line, backfilled points hollow, `casesChanged` points annotated "Cases changed"; table below with Date, Set, Models, Cases, Action, Type, Cost), **By Scenario** (latest of each set side by side), **What It Got Wrong** (tabs Tuned Set / Held-Out Set; invoice, scenario, what failed, rationale), **How This Is Measured** (seeds and case counts from `sets`, demo invoice excluded, tuned-set caveat, run notes, links via `repoLink` to `RESULTS.md`, `RESULTS-heldout.md` and the evals folder).
- Empty state for an agent with no runs: "No eval runs recorded for this agent yet."
- Glossary: update "Eval pass rate" to "How often the agent chose the labelled action on the held-out set (or the tuned set, until the held-out set has been run), from the latest recorded eval run."; add "Held-Out Set" ("Labelled cases from a different seed that were never used to tune the agent's prompts or policy. Its score is the honest measure of cases the agent has not seen.") and "Tuned Set" ("The labelled cases the agent's prompts and policy were developed against. Its score is likely higher than on unseen cases.").

- [ ] **Step 1: Implement the page and links.**
- [ ] **Step 2: Verify build** — `pnpm --filter @agents/web build` and `pnpm test` (all suites except the two Temporal workflow suites that need `temporal.download`, which fail in the cloud container for network reasons only).
- [ ] **Step 3: Verify in the browser** using the `run` skill: start the API with stub sources (as `apps/api/test/app.test.ts` builds them) and `evalsDir` pointing at the repo, serve the built web, open `#/evals` at 1440×900 and at phone width (390×844); screenshot both, plus the agent page row and the Overview line. Check: figures match `RESULTS.md`, held-out column reads "Not run yet", gap sentence is the not-run copy, first run's point is hollow and the second annotated "Cases changed", no horizontal scroll on phone.
- [ ] **Step 4: Commit** — "Portal: Evals page".

---

## Hand-off notes

- After Task 6, the held-out set shows "Not run yet" until someone runs `EVAL_SET=heldout scripts/local/invoice-evals.sh` on k3d (about $0.50), commits the record and `RESULTS-heldout.md`, and rebuilds the portal image.
- The current code's prompt version (2026-11-21.2) is newer than the one the 97.9% run used (2026-11-20.1). A fresh tuned run alongside the first held-out run gives a like-for-like comparison.
