# Business case: FinOps Cost Sentinel

- **Category:** Engineering operations (cloud cost management)
- **Pattern:** Analysis and explanation ([ADR-0019](../../../docs/adr/0019-pattern-agent-portfolio.md), pattern 4)
- **Status:** Built (prototype); not yet run on a cluster, evals written but not run. Design and what was checked: [README](README.md)
- **Users:** Engineering leads and service owners who ask why spend moved; the platform or FinOps engineer who approves cleanup and rightsizing

## Summary

Someone sees the cloud bill go up and asks why: "Why did spend jump last week?" or "What are we paying for GPUs we don't use?". Answering it means slicing the billing export by service, project, resource and tag, ruling out billing artifacts (a credit that ended, a late export, a commitment that expired), finding who owns the spend, and writing it up. An engineer does this by hand in a console or a notebook, and the answer arrives days later, or never.

The FinOps Cost Sentinel answers that question in minutes. It reads billing data in the open **FOCUS** format only through a fixed set of governed queries, never free-form SQL. It breaks the change down into drivers that add up to the total, checks for billing and data causes before it names a usage cause, attributes each driver to an owner, and explains the result with every figure cited to the query that produced it. Where it finds waste (idle GPUs, overprovisioned VMs, dev environments left running), it proposes a fix with a savings figure computed by a deterministic query. A person approves every proposed change, and the agent changes no infrastructure.

## Business purpose

The bill shows what was charged; it doesn't explain it. Typical causes of a cost change:

| Cause | What it looks like | Evidence that settles it |
|---|---|---|
| Usage growth or a new workload | One service, project or application grows; usage quantity rises with cost | Usage quantity next to cost; deploy or tag history for the application |
| Idle or forgotten resources | Cost continues while utilization is near zero (a GPU node pool after a training job, a test cluster) | Daily cost and utilization for the resource |
| Overprovisioning | Steady cost, low average utilization | Utilization against the machine size; the price of the next size down |
| Pricing change, not usage | Effective cost rises while usage is flat (a commitment discount expired, a free tier ran out) | Commitment coverage; effective cost against list cost; usage quantity |
| Billing artifacts | A credit or adjustment, tax, or a refund moves the total | Charge category breakdown (usage, credit, adjustment, tax) |
| Data gaps | A day missing from the export looks like a drop, then a catch-up looks like a spike | Export coverage by day and account |
| Unattributed spend | Spend with no owner tag grows | Cost by tag, untagged share |

Unexplained spend costs money several ways: waste runs for weeks before anyone looks, teams overreact to billing artifacts, owners never learn what their services cost, and the people who understand the bill become a bottleneck.

## Value proposition

| Benefit | How it's measured |
|---|---|
| Faster answers to "why did spend move?" | Time from question to cited answer |
| Waste found and removed sooner | Days an idle or overprovisioned resource ran before it was flagged; savings approved per month |
| Fewer wrong explanations | Answers that name a billing or data cause when that was the cause, instead of a usage story |
| Spend has owners | Share of the change attributed to an owner; untagged share reported on every answer |
| Answers people can check | Share of answers whose figures all trace to a query result (target: 100%) |

**How value would be calculated.** Savings = the monthly run-rate of approved recommendations, from the deterministic savings query, plus waste days avoided. We don't put figures on engineering time saved: how long a cost investigation takes varies too much by organization to claim. A pilot would measure the before/after on the organization's own bill.

## Cost

Cost per question, using the model price assumptions in [ADR-0017](../../../docs/adr/0017-prototype-agent-portfolio.md#cost-assumptions-used-in-the-business-cases) (estimates, to check against real runs):

| Step | Model | Tokens (input / output) | Approx. cost |
|---|---|---|---|
| Scope the question | `fast` | 2,500 / 400 | $0.001 |
| Investigate (up to 6 tool rounds) | `fast` | 20,000 / 1,500 | $0.011 |
| Explain, with drivers and caveats | `smart` | 10,000 / 1,500 | $0.026 |
| Prompt-injection screening | `guard` | (per call) | under $0.001 |
| Waste scan and recommendation text | none: SQL and code | – | $0 |
| **Per question** | | | **about $0.04** |
| Each follow-up question on the same case | | | about $0.02 |

- **Queries:** on k3d the data is in the cluster's Postgres and costs nothing per query. With BigQuery, every query is capped by maximum bytes billed, and the synthetic dataset fits within BigQuery's monthly free query allowance.
- **Budget:** its own LiteLLM key, $3 per 30 days in the prototype, enough for about 75 questions.

## Risks

| Risk | Impact | Mitigation |
|---|---|---|
| Wrong figure stated confidently | Bad decision, loss of trust | Figures come only from governed queries. The model never does arithmetic; the activity fills amounts in from the cited query results and rejects any it can't trace |
| Drivers that don't add up to the change | A misleading story | Deterministic reconciliation: the drivers plus "everything else" must equal the total change, or the answer is flagged |
| Usage explanation for a billing or data cause | Teams chase a problem that isn't there | Data coverage and charge-category checks run before any usage explanation (a written rule in the skill, checked by evals) |
| Correlation stated as cause | Wrong owner blamed | Answers say "contributed" and "associated with", and name a cause only when the data shows it (for example a commitment's end date) |
| Free-form SQL or a runaway query | Wrong definitions, cost | No tool runs arbitrary SQL. Each tool is a parameterized query over the FOCUS table; dimensions come from a fixed list. Maximum bytes billed on BigQuery |
| Instructions hidden in tag values or resource names ("ignore previous rules…") | Agent bypasses rules | Tag values and names are untrusted content: they pass the gateway's injection check, and the model reports text addressed to the system, which ends the case as `blocked` |
| A recommendation deletes something that matters | Outage | The agent changes nothing. Every recommendation needs a person's approval and is recorded, not executed. Production resources are never proposed for deletion, only for rightsizing |
| Synthetic data makes results look better than reality | Pilot disappointment | Success measures below say what a pilot on real data would have to prove |

## Controls

Platform-wide controls are listed in [ADR-0017](../../../docs/adr/0017-prototype-agent-portfolio.md#shared-controls-every-agent). Controls specific to this agent:

| Control | How |
|---|---|
| Governed queries only | The `finops-read` MCP server exposes parameterized queries over the FOCUS table, as a read-only database role. The cost metric and the dimensions come from fixed lists |
| Deterministic figures | Totals, deltas, the driver breakdown, idle detection and savings estimates are SQL. Reconciliation is code with unit tests. The model chooses which breakdown to look at and writes the explanation |
| Billing and data causes first | Coverage and charge-category checks are workflow steps, not something the model may skip |
| Read and write are separate servers | `finops-write` can only record answers and recommendations with their status and approver; only the workflow calls it |
| Approval for every recommendation | No recommendation is recorded as approved without a person. The prototype executes nothing; opening a rightsizing pull request is a later milestone that reuses the CVE Remediator's GitHub tools |
| Cited answers | Every driver and figure cites an evidence record. The activity rejects citations to records it didn't retrieve |
| Full trail | Temporal history plus the recorded answer: question, plan, queries and their arguments, evidence, approver, skill and prompt versions |

## Prototype scope and success measures

**In scope:** a synthetic company's Google Cloud bill in FOCUS 1.0 columns over 90 days, with resource utilization and owners, in Postgres; seeded scenarios for every cause above, plus questions the agent must decline and an injection planted in a tag value; question → scope → measure → data checks → investigate → reconcile → explain → recommend → approval; follow-up questions on the same case; recording answers and decisions.

**Out of scope:** acting on recommendations (no infrastructure changes), forecasting, budgets and alerting (the platform's own [cost guardrails](../../../docs/adr/0015-cost-guardrails.md) do that), non-Google providers, real billing data in the evals.

**Success measures (on the labelled synthetic question set):**

| Measure | Target |
|---|---|
| Top driver identified correctly | 90% or more |
| Cause category matches the label (usage, idle, overprovisioned, pricing, billing artifact, data gap, unattributed) | 85% or more |
| Answers whose drivers reconcile to the total change | 100% |
| Figures in the answer that trace to a query result | 100% |
| Billing-artifact and data-gap scenarios explained as such, not as usage | 100% |
| Out-of-scope questions declined, injection in a tag blocked | 100% |
| Waste scenarios with the expected recommendation, sent for approval | 90% or more |
| Cost per question | under $0.10 |

A pilot on real data would have to prove the same measures on the organization's own bill, plus the time-to-answer and savings figures above.
