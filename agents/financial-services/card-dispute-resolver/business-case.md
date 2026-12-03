# Business case: Card Dispute Resolver

- **Category:** Business problem (card issuing operations, consumer compliance)
- **Status:** Designed, not built ([design](../../../docs/superpowers/specs/2026-12-03-card-dispute-resolver-design.md)). Exception resolution (pattern 1, [ADR-0019](../../../docs/adr/0019-pattern-agent-portfolio.md)) with regulatory deadlines. Build timing to be decided.
- **Users:** Dispute analysts and their supervisors at a US card issuer; compliance and audit as readers of the case record

## Summary

When a customer says a charge on their card is wrong, federal rules start a clock. For a debit card (Regulation E), the bank must decide within 10 business days or give the money back provisionally while it investigates, and finish within 45 or 90 days. For a credit card (Regulation Z), it must acknowledge within 30 days, stop collecting the disputed amount, and resolve within two billing cycles. The rules also say what the bank may not do: require a police report, insist the customer call the merchant first, or deny a claim because a fraudster tricked the customer into giving up a code. Separately, the bank tries to recover the money from the merchant through the card network, on a different clock.

The Card Dispute Resolver works each dispute as a durable case. A cited policy engine decides which rules apply and computes every deadline. The agent gathers the evidence from the bank's systems, assesses the claim with every point cited, posts provisional credit on time, files the chargeback, waits for the merchant, and drafts the letters. It acts alone only when the result favours the customer; every denial or reversal goes to an analyst, and every letter is checked against the reasons the rules forbid.

## Business purpose

**The problem**

- **The deadlines are law, and they are missed.** Late or missing provisional credit, and late notices, are among the Federal Reserve's most-cited consumer compliance violations (2024 findings, published 2026). CFPB supervisory reports have repeated the same findings since at least 2021.
- **Denials go wrong in predictable ways.** Regulators have cited banks for denying claims because of customer "negligence", for requiring police reports or merchant contact first, and for letters that don't explain the decision or the customer's right to see the documents relied on.
- **Automation without a person has already been punished.** In 2022 a bank paid $225 million in part for denying error claims on the strength of an automated fraud filter.
- **Two clocks get confused.** The bank's duty to the customer is set by regulation; its right to recover from the merchant is set by network rules. Treating a lost chargeback as a reason to deny the customer is a compliance failure.
- **Decisions have to be reconstructable.** Examiners, auditors and customers' complaints all ask the same question later: why was this decided, on what evidence, under which rule, by whom.
- **Volume is large.** Visa reported 106 million disputes worldwide in 2025, up 35% since 2019 (network figure). Card complaints about "a problem with a purchase shown on your statement" are the largest card category in the CFPB complaint database.

**What the agent does**

1. Receives a dispute from the intake queue, with the customer's own words and the time of notice.
2. Asks the policy engine which rulebook applies (debit or credit; out-of-scope rails go to a person) and computes every deadline, each with its citation. Durable timers watch each one.
3. Sends the acknowledgement where required.
4. Gathers evidence from the card processor, the fraud platform and past disputes, each item traced to its source record.
5. Assesses the claim (unauthorized, not received, not as described, duplicate, and so on), citing the evidence, and lists any signs the customer made the purchase as indicators for a person, never as a conclusion.
6. Posts provisional credit on time if the case won't be decided first.
7. Files the chargeback, waits durably for the merchant's response, and reads it as untrusted content.
8. **Decides alone only in the customer's favour and under a threshold.** Otherwise it **pauses for an analyst**, with the proposal, the evidence, the rules and a draft letter.
9. Drafts the letter from an approved template; the policy linter blocks forbidden reasons and missing required elements, including in an analyst's edits.
10. Posts the final adjustment and closes the case with its full history.

## Value proposition

| Benefit | How it's measured |
|---|---|
| No missed regulatory deadlines | Share of cases with every deadline met (target: 100%) |
| Provisional credit on time | Business days from notice to provisional credit |
| Fewer letters with forbidden or missing content | Share of queued letters passing the linter (100% by construction); QA findings per 100 letters, before vs. after |
| Less analyst time per dispute | Handling minutes per dispute, before vs. after |
| Analyst time spent on judgment, not assembly | Share of cases the agent completes alone (favourable, under threshold); share of analyst time on adverse cases |
| Decisions that can be reconstructed | Share of cases where every decision links to a rule, evidence and a person or the agent (target: 100%) |
| Consistent outcomes | Outcome agreement with a QA re-review sample |

No value model: dispute volumes, handling times and labor rates vary by issuer and are not something this project can validate. A pilot would measure the benefits above against the issuer's own baseline. For context only, a network-sponsored study puts US issuers' operational cost at about $9–10 per dispute (Javelin, summarized by Mastercard).

## Cost

| Item | Estimate |
|---|---|
| Model usage per dispute | ~3–4 `fast` calls (evidence, merchant response, letter) + 1–2 `smart` calls (assessment, reassessment): roughly 40,000 tokens in, 5,000 out ≈ **$0.03–0.05** |
| Waiting time | Free: a waiting Temporal workflow uses no compute. Disputes wait weeks for merchant responses |
| Infrastructure | Shared platform cost (~$0.08–0.15/hour while the cluster is up), plus five small MCP servers |
| Prototype build | ~3–4 weeks: policy engine and verified rule table, workflow with clocks, three Toolbox servers, mock network server, synthetic card platform, letter templates, evals, case page additions |
| **Monthly model cost at 5,000 disputes** | ~$150–250 |

**Production cost drivers** (not in the prototype): integration with the card processor, fraud platform, core banking, correspondence and network APIs; compliance ownership and review of the policy table; model governance; analyst training.

## Risks

| Risk | Impact | Likelihood |
|---|---|---|
| Wrong rulebook or deadline computed | Regulatory violation across many cases | Low |
| A deadline passes undecided | Regulatory violation; customer harm | Medium (without controls) |
| Adverse decision made without a person | Regulatory and enforcement exposure | Low |
| Letter gives a forbidden or inaccurate reason | Violation; complaint; UDAAP exposure | Medium |
| Agent misreads evidence and recommends the wrong outcome | Wrong credit or wrong denial proposal; analyst rework | Medium |
| Merchant documents or customer narrative contain injected instructions | Agent steered to a wrong outcome | Low |
| Another customer's data appears in a case or letter | Privacy breach | Low |
| Outcomes differ unfairly across customer groups | Fair-lending and UDAAP exposure | Low |
| Policy table drifts from current rules or network codes | Systematic error | Medium over time |

## Controls

| Control | Type | Addresses |
|---|---|---|
| Deterministic policy engine decides rulebook, deadlines, amounts and provisional credit; every rule cited, verified against the regulation, versioned and unit-tested | Preventive | Wrong rulebook or deadline |
| Durable timer per deadline that keeps running after a case goes to a person, a warning escalation before it, and a customer-favourable default at the last business day (any amount) | Preventive / detective | Missed deadline |
| Asymmetric routing: denials, reversals, partial outcomes and misuse indicators always go to an analyst; write tools are workflow-only | Preventive | Adverse decision without a person |
| Policy linter on every letter, including analyst edits; letter reasons from a closed list | Preventive | Forbidden or inaccurate reasons |
| Assessment must cite retrieved records; uncited proposals go to a person; amounts from the engine, never the model | Preventive | Misread evidence |
| Documents and narratives treated as data, screened by the injection guardrail; instructions found block the case for a person | Preventive | Injected instructions |
| Tools scoped to the case's account; retrieval by case id | Preventive | Cross-customer exposure |
| Every action records who did it: an analyst, the agent, or the deadline default. Production adds enforced analyst and supervisor roles and maker-checker (an editor can't approve their own edit) | Preventive / detective | Adverse decision without a person; accountability |
| No demographic fields in the agent's data; outcome monitoring by segment (production) | Preventive / detective | Unfair outcomes |
| Each rule records the source and date it was verified against; rule changes reviewed like code and run the evals | Detective | Policy drift |
| Full case record (rules fired, evidence, reasoning, approvals, tool calls, letters) kept at least 2 years | Detective | All |

## Prototype scope and success measures

- **In scope:** debit (Reg E) and credit (Reg Z) consumer card disputes; synthetic card platform, fraud signals and network; provisional credit, chargeback and one merchant response; analyst review; letters with linting; case page with both clocks and rule citations; evals with a held-out set.
- **Out of scope:** P2P, ACH, wires and scam payments the customer sent (routed to a person); pre-arbitration and arbitration; commercial cards; customer-facing channels; real bank names, letters or data.
- **Success:** every eval target in the design met, including 100% of deadlines met and 100% of adverse outcomes routed to an analyst, at under $0.05 per dispute.
