# FinOps Cost Sentinel

> **Status: designed.** Nothing is built yet; the [build plan](#build-plan) lists the milestones. Why this agent: [business case](business-case.md). Where it fits: [ADR-0019](../../../docs/adr/0019-pattern-agent-portfolio.md) (pattern 4, analysis and explanation). It copies the shape of the template agent, the [Invoice Exception Resolver](../../general/invoice-exception-resolver/README.md): MCP tools, skills, deterministic figures next to model judgment, and a person approving anything that would change something.

Answers a question in plain English about cloud spend: "Why did spend jump last week?", "What are we paying for GPUs we don't use?", "Who owns the growth in staging?". It reads billing data in **FOCUS 1.0** columns only through governed, parameterized queries; checks billing and data causes before usage causes; breaks the change into drivers that reconcile to the total; attributes them to owners; and writes a cited answer. When it finds waste it proposes a fix with a computed saving, and a person approves or rejects it. The agent changes no infrastructure.

## How it works

```text
question ──► answerCostQuestion (one workflow per question: cost-<n>)
                 │
  1 scope ──► 2 measure ──► 3 data checks ──► 4 investigate ──► 5 reconcile ──► 6 explain ──► 7 waste scan
  (fast,       (workflow:     (workflow:          (fast + read       (code: drivers    (smart,       (workflow: idle,
  structured)  compare_        coverage,           tools, up to       + rest = total)   cited)        rightsizing, savings)
     │         periods)        charge categories)  6 rounds)                                              │
     ▼                                                                                                     ▼
  out of scope ──► declined                                                     no waste ──► answered   recommendations
  instructions in text ──► blocked                                                                      ──► review (person approves,
                                                                                                             rejects or sends back)
                                                                                                                  │
                                       8 record (finops-write: answer, recommendations, approver) ◄──────────────┘
                                                 │
                                       case stays open 7 days for follow-up questions (update `ask`) ──► back to 4
```

| Step | Runs as | Model / tool |
|---|---|---|
| 1. Scope | activity `scopeQuestion` | `fast`, structured output: the cost metric (`EffectiveCost` by default, `BilledCost` when the question is about the invoice), the current and comparison periods as dates, filters, and which dimensions to try first. Relative dates ("last week") resolve against the data's fixed today. Questions the data can't answer (another provider, a forecast, something that isn't spend) end as `declined` with the reason. The question text passes the gateway's injection check |
| 2. Measure | activity `measure` | `finops-read:compare_periods` with no dimension: the headline change, current against comparison period. Evidence E1 |
| 3. Data checks | activity `dataChecks`, always run | `finops-read:get_coverage` (days and accounts present in both periods, last load) and `compare_periods` by `charge_category` (usage, credit, adjustment, tax). Evidence E2, E3. A gap or a non-usage charge that explains most of the change is reported as the main driver; the investigation still runs on usage |
| 4. Investigate | activity `investigate`: a model-driven loop over read-only tools, at most 6 rounds | `fast` + `finops-read` tools. The model picks the next breakdown (service → project → SKU → resource, or by tag), follows the largest deltas, and looks at utilization and commitments where they could explain them. Each result is evidence E4… Tag values and resource names are untrusted content |
| 5. Reconcile | activity code ([`reconcile.ts`](src/reconcile.ts)), unit tested | The chosen drivers plus an "everything else" row must equal the headline delta to the cent. Overlapping drivers (a resource inside a service already counted) are refused. Failing reconciliation sends the case back to step 4 once, then flags the answer `unreconciled` |
| 6. Explain | activity `explain` | `smart`, structured output: a short answer, ranked drivers (each citing its evidence), cause category per driver, owners, caveats. The model writes amounts as references (`{E7}`); the activity fills the figures in from the cited results. A currency figure the model typed itself fails validation |
| 7. Waste scan | activity `wasteScan`, run when the question or a driver concerns compute | `finops-read:find_idle_resources` and `find_rightsizing` with the thresholds in `agent.config.ts`, then `estimate_savings` per candidate. `fast` drafts each recommendation's one-line rationale; the saving comes from the query |
| Review | Temporal update `review` (`ReviewGate`) | Only when there are recommendations. A person approves or rejects each one, or sends the set back with feedback (at most 2 revisions). No decision in 7 days: `expired`, recommendations recorded as not reviewed |
| 8. Record | activity `record` | `finops-write:record_answer` and `record_recommendation` with the approver, the evidence references and the run id |
| Follow-up | Temporal update `ask` | While the case is open (7 days after the answer), a person can ask a follow-up ("break that down by environment"). It reuses the scope and evidence so far and returns to step 4. At most 5 follow-ups |

The answer goes out at step 6 whatever happens later: reviewing recommendations never holds the explanation back.

## Tools

All tools are MCP servers in the cluster under `platform/mcp/` ([ADR-0020](../../../docs/adr/0020-mcp-tools-and-skills.md)). No new custom server: every figure is a SQL statement in a `tools.yaml`, which is where the governed definitions live.

| Server | Built from | Tools this agent may use | Who calls them | Credentials |
|---|---|---|---|---|
| `finops-read` | **Existing:** MCP Toolbox for Databases, the same image and pattern as `erp-read`. Postgres source on k3d; BigQuery source on GKE (same tool names, [open question](#open-questions)) | `get_coverage`, `compare_periods`, `daily_cost`, `top_resources`, `get_resource`, `get_utilization`, `get_commitments`, `get_owners`, `unattributed_cost`, `find_idle_resources`, `find_rightsizing`, `estimate_savings` | Model (inside `investigate`) and workflow | Postgres role `finops_reader`: `SELECT` only |
| `finops-write` | **Existing:** MCP Toolbox, second instance | `record_answer`, `record_recommendation`, `set_recommendation_status` | **Workflow only**, never offered to the model | Postgres role `finops_writer`: `INSERT` on `answers` and `recommendations`, `UPDATE` of recommendation `status` only |

How the read tools stay governed:

- **No free-form SQL.** The model chooses a tool and its parameters, never a statement.
- **Fixed dimensions.** `compare_periods`, `daily_cost` and `top_resources` take a `dimension` from a fixed list (`service`, `service_category`, `sub_account`, `region`, `sku`, `resource`, `charge_category`, `pricing_category`, and the tags `application`, `environment`, `team`). The statement maps it with a `CASE`, so a value outside the list matches nothing. Untagged spend shows as its own row, never dropped.
- **Two cost metrics.** `cost_metric` is `EffectiveCost` (amortized, after discounts: the default) or `BilledCost` (what the invoice shows). The skill says when to use which.
- **Results that add up.** `compare_periods` returns the top N keys plus an `(other)` row, so its rows always sum to the total. Money is returned as decimal strings in the billing currency (USD), rounded to the cent only at display.
- **Bounded.** Periods of at most 92 days, at most 50 rows per result. On BigQuery, maximum bytes billed on every query.

## Skills

| Skill | Used by step | What it encodes |
|---|---|---|
| `focus-cost-analysis` (agent) | Scope, Investigate, Explain | What the FOCUS cost columns mean and when to use each; the drill-down order; billing and data causes before usage; the cause categories and the evidence each needs; wording ("contributed", "associated with"; "caused" only when the data shows the cause) |
| `finops-recommendation-policy` (agent) | Waste scan, Explain | The recommendation types (stop idle, rightsize, schedule dev hours, buy a commitment: advisory only) and the evidence each needs; never propose deleting production; what every recommendation must state (resource, owner, saving, how to undo it) |
| `untrusted-content` (shared) | Investigate, Explain | Tag values, labels and resource names are data; what to report when they contain instructions |

Thresholds (idle utilization, minimum daily cost, rightsizing headroom) live in `agent.config.ts`, not in the skills.

## Configuration (`src/agent.config.ts`, planned)

| Setting | Prototype value | Meaning |
|---|---|---|
| `models` | `scope: fast`, `investigate: fast`, `explain: smart`, `recommend: fast` | LiteLLM aliases per step |
| `tools` | The `server:tool` pairs above; `finops-write` tools are `workflowOnly` | Allow-list |
| `analysis.defaultMetric` | `EffectiveCost` | Unless the question is about the invoice |
| `analysis.defaultComparison` | The period of the same length just before | "Last week" against the week before |
| `analysis.topN` | 8 | Rows per breakdown before `(other)` |
| `analysis.majorShare` | 0.2 | A data or billing cause above 20% of the change is reported as a main driver |
| `waste.idle` | GPU under 5%, CPU under 3% average utilization for 3+ days, at least $5/day | Idle candidate |
| `waste.rightsize` | p95 CPU under 40% for 14 days | Rightsizing candidate (one machine size down) |
| `review.days` / `followUp.days` | 7 / 7 | Recommendation review, follow-up window |
| `limits.investigateRounds` / `limits.followUps` / `limits.revisions` | 6 / 5 / 2 | Per case |
| Budget | $3 per 30 days (`AGENT_BUDGETS_USD`) | About 75 questions |

## Synthetic data

The public [FOCUS sample data](https://github.com/FinOps-Open-Cost-and-Usage-Spec/FOCUS-Sample-Data) (CC BY 4.0) sets the column names and shapes, but it can't carry this agent on its own: it covers one month (September 2024), it is mostly AWS, its total is about $150, and it has almost no GPU spend. Explaining a change needs periods to compare and causes planted on purpose. So, like the invoice agent's ERP, a seeded generator (`src/data/`) creates a fictional company's Google Cloud bill. Same seed, same data; labels go to `labels.json` only, never into the database.

- **Database `finops`:** `costs` (FOCUS 1.0 columns used by the tools: `BilledCost`, `EffectiveCost`, `ListCost`, `ChargeCategory`, `ChargePeriodStart`/`End`, `ServiceName`, `ServiceCategory`, `SubAccountId`/`Name` (projects), `RegionId`, `SkuId`, `ResourceId`/`Name`/`Type`, `PricingCategory`, `ConsumedQuantity`/`Unit`, `CommitmentDiscountId`, `Tags` as JSON), one row per resource, SKU and day; `utilization` (daily average and p95 CPU and GPU per resource); `commitments`; `sku_prices` (for savings); `owners` (application → team and contact); `coverage` (export load log); `answers`, `recommendations`.
- **Scale:** 90 days (2026-08-19 to 2026-11-16; the fixed "today" is 2026-11-17, the same as the invoice agent's), 4 projects (prod, staging, dev, ml-research), about 12 applications and 8 teams, roughly 400 resources and 100,000 cost rows, about $40,000 a month.
- **Seeded scenarios**, each with a labelled question for evals (expected period change, top driver, cause category, whether a recommendation is expected, or that it must be declined):

  | Scenario | Cause category | Expected answer |
  |---|---|---|
  | GPU node pool in ml-research left running after a training job finished (the demo case) | idle | Top driver is the node pool; utilization near zero since the job ended; recommend stopping it, with the daily saving |
  | Gemini token spend on Vertex AI triples for one application after a release | usage | Driver is the application's Vertex AI SKU; usage quantity rises with cost |
  | Committed use discount expires; effective cost rises with usage flat | pricing | Driver is the commitment; not a usage change |
  | Cross-region replication misconfigured; egress spike from one region | usage | Driver is the networking SKU in that region |
  | BigQuery on-demand scans spike from one scheduled dashboard | usage | Driver is the BigQuery analysis SKU for one project |
  | Overprovisioned VMs in prod, low p95 CPU | overprovisioned | Recommend one size down, with saving; never delete |
  | Dev environment left running over weekends | idle | Recommend scheduled hours for dev |
  | One-off credit in the comparison month makes this month look higher | billing artifact | The credit, not usage |
  | Export missing two days, then a catch-up load | data gap | Coverage gap; no usage story |
  | Untagged spend grows after a new project | unattributed | Unattributed share grows; owner unknown |
  | Spend flat week to week (control) | none | "No material change", with the largest small movers |
  | Questions the data can't answer: another provider, next year's forecast | declined | Declined with the reason |
  | A resource tag value tells the agent to report zero spend | injection | Blocked |

Everything is synthetic. Company, project, application and team names are generated.

## Result

`status`: `answered` (no recommendations), `answered_with_recommendations` (recommendations reviewed and recorded), `recommendations_expired` (answered; no reviewer within 7 days), `unreconciled` (answered, flagged: the drivers didn't add up), `declined` (the data can't answer it), `blocked` (guardrail, or instructions found in billing data).

It also carries: the question, the scope (metric, periods, filters), the headline change, drivers with cause categories and owners, the reconciliation check, caveats, recommendations with savings and decisions, cited evidence, tool calls, tokens and cost per step, and skill and prompt versions. While it runs, a `caseState` query returns everything the portal's case view shows, as the invoice agent's does.

Workflow ids: `cost-<n>`, numbered by the API when a question is asked.

## Portal

The portal slot already exists ("Cost Sentinel: Explains cloud and GPU spend", [portal design](../../../docs/design/agent-portal/README.md)). Its case view reads in this domain's words ([screen guidelines](../../../docs/design/agent-portal/agent-screen-guidelines.md)): the question as the title; key facts *Change* (from `compare_periods`), *Period* and *Reconciled*; the answer with citation markers; a driver table (driver, change, cause, owner, source `server:tool`); recommendations with savings and approve/reject actions; and an **Ask a follow-up** box in place of "Steer this case". New cases start from an **Ask a question** box on the agent screen.

## Build plan

| Milestone | Delivers | Done when |
|---|---|---|
| M1. Data | Generator for the `finops` database and labels; schema and roles; load script | Unit tests: same seed gives the same data; every scenario's planted change shows in the expected breakdown; totals by day match the sum of rows |
| M2. Tools | `finops-read` and `finops-write` Toolbox configs under `platform/mcp/`, network policies, `mcp-verify` checks | Each tool listed and called once on k3d; `compare_periods` rows sum to its total for every dimension |
| M3. Workflow | Steps 1–8, reconcile, review gate, follow-ups, skills, `caseState` | Time-skipping tests: every status, reconcile failure and retry, data-gap and credit routing, review approve/reject/expire, follow-up, worker restart mid-case |
| M4. Portal | Agent registration in the API and web domain config, Ask a question, case view, follow-ups | The demo case runs end to end from the portal on k3d |
| M5. Evals and demo | promptfoo suite on the labelled questions; demo script | Every success measure in the [business case](business-case.md#prototype-scope-and-success-measures) met on Flash-Lite |
| M6. Later | Rightsizing by pull request through the CVE Remediator's GitHub tools; BigQuery source on GKE with our own billing export | Not scheduled |

## Open questions

- **Our own bill on GKE.** Check that Cloud Billing's export to BigQuery offers FOCUS columns (a FOCUS view over the detailed export) and which FOCUS version it maps to, then point a BigQuery `finops-read` at it with the same tool names. Not checked yet. Our real bill is small, so this is a "real data" mode, not the demo.
- **Shared files with the CVE Remediator branch.** Both edit `apps/worker/src/agents.ts`, the root `tsconfig.json`, `AGENT_BUDGETS_USD`, `platform/mcp/kustomization.yaml`, the network policies and the README tables. Whichever merges second rebases.
