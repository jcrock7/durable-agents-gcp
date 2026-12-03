# Card Dispute Resolver: design

- **Date:** 2026-12-03
- **Status:** Ready for owner review (builder check done). Design now, build later: nothing here is scheduled to build until the owner says so (after #51 and #49).
- **Pattern:** Exception resolution ([ADR-0019](../../adr/0019-pattern-agent-portfolio.md), pattern 1, the Invoice Exception Resolver's shape), with one thing no built agent has: **legal deadlines that run against the agent while it waits**.
- **Folder:** `agents/financial-services/card-dispute-resolver` (portal name "Dispute Resolver"). Today the folder holds only [`business-case.md`](../../../agents/financial-services/card-dispute-resolver/business-case.md), so `pnpm create-agent card-dispute-resolver --industry financial-services` builds it in place ([golden path](../../golden-path.md)).

## Intent

A card dispute is a customer saying "this charge on my card is wrong": I didn't make it, it never arrived, I was charged twice, my refund never came. For a large US card issuer, disputes are a high-volume process and a standing regulatory risk. Federal rules set hard deadlines, say what the bank must do while it investigates, and say what reasons it may not use to deny a claim. Examiners find the same failures year after year: provisional credit given late, claims denied for reasons the rules forbid, denial letters that don't explain, and decisions nobody can reconstruct. One bank paid $225 million in part for denying error claims on the strength of an automated fraud filter alone.

The owner's brief: show how a large US card issuer might handle the dispute process with

1. **complete transparency on decisions**,
2. **guardrails rooted in policy**,
3. **human review where appropriate**, and
4. **integration with the other systems a bank already has**.

It started from someone in the industry naming disputes as a big risk and process at a large bank. Public research (below) says that at a large US issuer this most likely means consumer card and deposit disputes under Regulation E and Regulation Z. The agent is built for a **fictional bank with synthetic data**; it names and brands no real bank, and the design must work for any US issuer.

Why this fits the repo's honesty rule (ADR-0019, "the work and its rules are publicly documented"): every guardrail cites a public regulation section, so no part of the design rests on industry figures we can't check. It is the first financial-services idea that can be built rather than kept as a business case.

## Decisions made with the project owner

1. **Scope: consumer card disputes on both rulebooks.** Debit cards (Regulation E) and credit cards (Regulation Z / Fair Credit Billing Act), with the agent choosing the rulebook per case. P2P (Zelle-style), ACH, and wires arrive only as cases the agent routes straight to a person.
2. **Design now, build later.** This document plus a business case. The build is a later decision, queued after #51 and #49.
3. **Entry point: an operations queue and a case page.** A dispute arrives as a structured intake record (as if taken in the app or by phone), with the customer's own words. Everything is seen through the dispute analyst's case page in the existing portal. No customer-facing surface.
4. **Asymmetric autonomy.** The agent may act alone only when the result favours the customer (provisional credit on time; approving a clear-cut claim under a threshold; filing those chargebacks). Any denial, reversal of credit, partial outcome, suspicion that the customer made the purchase, or amount over the threshold needs an analyst.
5. **Network side: file the chargeback and handle one merchant response.** The agent files the chargeback through a mock network API, waits durably for the merchant's response, reads it, and proposes accept or escalate. Pre-arbitration and arbitration go to a person.
6. **Approach A: a cited policy table in code.** A deterministic TypeScript engine over a versioned table of rules, each with an id, a citation and a plain-English line. It picks the rulebook, computes every deadline, decides when provisional credit is due, and lints letters. Every case records which rules fired.

## Goals

- Work one dispute end to end as a durable case: intake, rulebook and clocks, evidence, assessment, provisional credit, chargeback, merchant response, decision, letter, close.
- **Never miss a regulatory deadline.** Every clock is computed by the policy engine from the moment of notice, shown on the case page, and backed by a durable timer that escalates before it expires.
- **Make every decision reconstructable.** For each step, the case records the rules that fired (id, citation, policy version), the evidence (each item traced to its source system and record), the model's reasoning with citations, the person who approved, and every tool call.
- **Keep the bank's duty to the customer separate from its recovery from the merchant.** Two clocks, two outcomes, shown side by side. A lost chargeback never decides the customer's outcome.
- **Block forbidden reasons.** A policy linter checks every customer letter, whoever wrote or edited it, against the reasons the rules forbid.
- Show the boundary in the demo: a blocked letter, a deadline escalation, an out-of-scope rail routed to a person, an injected instruction in a merchant document, and a suspicion of customer misuse that goes to an analyst rather than being decided.

## Non-goals (v1)

- P2P, ACH, RTP/FedNow and wire claims. Classified and routed to a person with the rulebook named; not worked.
- Scam payments the customer sent themselves (authorized push payment fraud). Routed to a person; goodwill policy is a bank decision, not a rule.
- Commercial and corporate cards, and merchant-side (acquirer) disputes.
- Pre-arbitration and arbitration. Handed to a person with the case file.
- Customer-facing chat, app or status page. Letters are generated and queued, not delivered.
- Card blocking and reissue after fraud. Recorded as a recommendation for the analyst; the card platform action is out of scope.
- Credit bureau reporting. The Reg Z "don't report as delinquent while disputed" rule is enforced as a flag on the account; there is no bureau integration.
- Any real bank's name, brand, letters or data.

## Anti-goals (failure even if it "works")

- The agent, alone, denies a claim, reverses provisional credit, or labels a customer as having made the purchase themselves.
- A regulatory deadline passes with no decision and no escalation.
- A denial letter gives a reason the rules forbid, or omits the right to request the documents relied on.
- The model decides which rulebook applies, computes a deadline or an amount, or decides whether provisional credit is due.
- A lost or unfiled chargeback is the reason a customer is denied.
- Text in a merchant response, receipt or customer narrative steers what the agent does.
- The model reaches a tool that moves money or sends a letter.
- A decision on the case page can't be traced to a rule, a record or a person.

## Regulatory basis (what the policy table encodes)

Research on 2026-12-03 from public sources; this session could not open eCFR or consumerfinance.gov directly, so facts come from sources quoting them. **Every rule must be checked against the live regulation text before it enters the table** (the builder's first task; see "Verify before encoding").

### Which rulebook

| Account and rail | Rulebook | Agent handles? |
|---|---|---|
| Debit card (signature or PIN, card present or not), prepaid | Regulation E, 12 CFR 1005.11 (error resolution), 1005.6 (liability) | Yes |
| Credit card | Regulation Z, 12 CFR 1026.13 (billing errors), 1026.12(b) (unauthorized use), 1026.12(c) (claims and defenses) | Yes |
| P2P, ACH, RTP/FedNow from a consumer account | Regulation E | No: routed to a person |
| Wire (Fedwire or similar) | UCC Article 4A (excluded from Reg E by 1005.3(c)(3)) | No: routed to a person |
| Overdraft line tied to a debit card | Reg E error procedures (1026.13(i)) | No in v1: routed to a person |

### Regulation E (debit)

- **Notice:** any notice counts, including by phone. The clock starts at intake. The bank may ask for written confirmation within 10 business days, but may not delay the investigation for it.
- **Timely notice:** within 60 days of the statement first showing the error. Later notices still get an investigation; liability tiers change (below).
- **Decision:** within 10 business days of notice (20 for a new account: first deposit within 30 days).
- **Extension:** up to 45 calendar days (90 for point-of-sale debit card transactions, foreign-initiated transactions, and new accounts) **only if** provisional credit, including interest where applicable, is posted within the 10 (or 20) business days. The customer is told within 2 business days of the provisional credit.
- **Exception to provisional credit:** the bank required written confirmation and did not receive it within 10 business days.
- **Result:** reported within 3 business days of finishing. An error found is corrected within 1 business day.
- **No error found:** written explanation; notice of the right to request the documents relied on; if provisional credit is reversed, the date and amount, and 5 business days during which items are honoured up to that amount without overdraft fees.
- **Liability (1005.6):** $50 if reported within 2 business days of learning of loss or theft; up to $500 after that; potentially unlimited for transfers after 60 days from the statement, only if timely notice would have prevented them. Extenuating circumstances extend the periods. Consumer negligence does not increase liability.
- **Forbidden (rules and CFPB guidance):** requiring a police report, affidavit or notarized form before investigating or as a condition of a decision; requiring the customer to contact the merchant first; denying for negligence; treating a transfer as authorized because a fraudster tricked the customer into revealing card or login details; account terms that narrow these rights.
- **Records:** at least 2 years (1005.13).

### Regulation Z (credit)

- **Notice:** in writing, at the address the issuer designates, within 60 days of the statement first showing the error. (Many issuers accept phone and online notice; the fictional bank's policy treats online intake as written notice. Phone-only notice still opens a case, flagged "written notice not yet received".)
- **Acknowledge:** in writing within 30 days, unless resolved first.
- **Resolve:** within 2 complete billing cycles, and no later than 90 days.
- **While open:** don't collect the disputed amount or related finance charges; don't report it as delinquent; don't close or restrict the account because of the dispute (the amount may count against the limit).
- **Unauthorized use:** liability at most $50 (1026.12(b)).
- **No error found:** reasonable investigation, written explanation, documents on request, the amount owed and the usual grace period before it can be treated as late.
- **Claims and defenses (1026.12(c)):** a merchant-quality dispute can be raised against the issuer after a good-faith attempt to resolve it with the merchant, for purchases over $50 within the state or 100 miles (limits don't apply where the issuer and merchant are related). This is the one place "contact the merchant first" is a legitimate question, and only for this claim type on credit.
- **Records:** 2 years (1026.25).

### Card networks (the recovery side)

- The bank's duty to the customer comes from the regulation. The chargeback is a separate contractual right to recover from the merchant's bank, with its own deadlines (about 120 days for most reasons, unverified).
- Reason categories follow Visa's four groups (fraud, authorization, processing error, consumer dispute). The mock network API is shaped like Mastercard's public Mastercom API (claim, chargeback, merchant response), with reason categories mapped to both networks' published codes.
- "Compelling evidence" rules (Visa CE 3.0, Mastercard First-Party Trust) let a merchant show that the customer's own device made undisputed past purchases. This shifts the **chargeback** liability back to the bank. It is evidence for the analyst about the **customer** claim, not a decision.
- A merchant response that wins the chargeback does not by itself justify denying the customer. A missed network deadline is a bank write-off, never a customer denial.

### Verify before encoding

The builder's first task, against primary sources: the paragraph letters in 1005.11(c)–(e) and 1026.13(c)–(g); the 2-business-day provisional credit notice and the 1-business-day correction; whether the CFPB's EFT FAQs (2021) survived the May 2025 guidance withdrawal (the regulation itself is unchanged either way); current Visa and Mastercard time limits and reason codes; the Federal Reserve holiday calendar used for business days. Each rule in the table records the source it was checked against and the date.

## How it works

```text
intake queue ──► disputeIntakeQueue (parent, fan-out, max N in parallel)
                        │ one child per dispute
                        ▼
                resolveCardDispute
                        │
 1 classify rulebook ─► 2 start clocks ─► 3 acknowledge ─► 4 gather evidence ─► 5 assess ─► 6 route
   (policy engine)       (policy engine,    (Reg Z: letter,    (fast + read tools,  (smart,      (policy engine
   out of scope ──►       durable timers)    no approval)       up to 4 rounds)     cited)        + workflow rules)
   person                                                                                            │
        ┌──────────────────────────────────────────────┬──────────────────────────┬──────────────────┤
        ▼                                              ▼                          ▼                  ▼
  provisional credit (Reg E,                    file chargeback             analyst review     out of scope /
  policy engine says due; posted                (auto under threshold        (any adverse or    injection ──► person
  automatically before day 10)                  for clear-cut fraud;         over-threshold
        │                                        else after approval)        outcome)
        │                                              │
        │                                        7 wait for merchant response (durable; network clock)
        │                                              │ response arrives / network deadline passes
        │                                        8 read response (fast, untrusted content) ─► reassess (smart)
        ▼                                              ▼
                     9 decide (favourable: auto under threshold; adverse: analyst) 
                                               │
                     10 letter (template + model-filled fields) ─► policy lint ─► queue letter
                                               │
                     11 post final adjustment (credit stands / reversal with 5-day honour period) ─► close
```

**Two tracks, not one sequence (*builder-check call*).** After step 6 the workflow runs two tracks in parallel, and the diagram's vertical order is not a dependency:

- **The customer track** decides the customer's outcome as soon as the evidence supports it. For unauthorized-use claims (fraud), the agent's own evidence usually settles it, so a favourable decision under the threshold is made at once and does not wait for the merchant. For claims where the merchant's side is the evidence (not received, not as described, refund not processed), the customer track waits for the merchant's response, but only until the decision warning date; after that it proceeds on what it has, or escalates.
- **The recovery track** files the chargeback and handles the merchant's response. Its result feeds the customer track as evidence while the customer decision is still open; after the customer decision, it only updates the recovery outcome (recovered, written off). It never reopens a customer decision.
- **Filing the chargeback** is a recovery action against the merchant's bank, not a customer decision, so it is not gated on the customer outcome. The agent files on its own when the engine maps a reason code and the amount is under `approval.autoApproveCents`; above that, the filing waits for an analyst's approval of the filing, which is a separate item in the same review sheet.

**Clocks outlive a handoff (*builder-check call*).** Every case whose rulebook has deadlines (Reg E or Reg Z, including out-of-scope Reg E rails such as P2P and ACH) keeps its clock watch after it is handed to a person: the timers, the warning escalations, and the case page clocks stay live until a person records the outcome. What stops at a handoff is the agent's own judgment work (evidence, assessment, letters). Money actions after a handoff:
- Provisional credit for an in-scope Reg E case is still posted on time even when the case was blocked (for example, injection found in a merchant document): it favours the customer and the rule requires it.
- Out-of-scope rails get no money action from the agent; the clock watch escalates to a person.
- A blocked case is therefore "with a person, clocks running" on the portal, not "ended". A budget stop has the same effect: timers cost nothing, so only the model steps stop.

Throughout, every regulatory clock has a durable timer: at the warning point (configurable, default 2 business days before the deadline) the case escalates to a supervisor queue; if an undecided Reg E or Reg Z case reaches its last business day, the policy default applies (below).

| Step | Runs as | Model / tool |
|---|---|---|
| 1. Classify rulebook | activity `classifyRulebook` | `dispute-policy:classify_rulebook`: account type, rail, account age, transaction attributes → rulebook, claim family, `in_scope`. Out of scope (P2P, ACH, wire, overdraft line) ends the agent's work: the case goes to a person with the rulebook named |
| 2. Start clocks | activity `computeClocks`, then workflow timers | `dispute-policy:compute_clocks`: every deadline as a calendar date and a business-day count (bank business days, Federal Reserve holidays), each with its rule id and citation. The workflow sets a timer per deadline and per warning point |
| 3. Acknowledge | activities `renderLetter` → `lintLetter` → `queueLetter` | Reg Z: acknowledgement letter from an approved template, within 30 days (sent at once). No approval: it states facts and rights only. Reg E: the provisional credit notice is sent with step 6 |
| 4. Gather evidence | activity `gatherEvidence`: model-driven loop over read-only tools, at most 4 rounds | `fast` + model-visible tools (`card-processor`, `fraud-signals`, `card-network:get_case` when one exists). E1 is the intake record, E2 the disputed transaction, E3… each tool result. Every item carries its source system, table and record id |
| 5. Assess | activity `assessClaim` | `smart`, structured output: claim type (unauthorized: card-present, card-not-present, account takeover, credentials obtained by fraud; not received; not as described; duplicate; incorrect amount; refund not processed; recognized after all), the facts that support it with evidence citations, first-party misuse indicators with citations, recommended outcome, confidence. Citations checked against the evidence list; the amount comes from the policy engine (`compute_amounts`: disputed amount, interest, liability cap), never the model |
| 6. Route | workflow code ([`route.ts`] at build) using `dispute-policy:check_outcome` | The engine checks the proposed outcome against the rules (is this denial reason allowed for this claim type? is the liability within the cap? is provisional credit due?). Workflow rules from `agent.config.ts` then pick the path (see "Who decides what") |
| Provisional credit | activity `postProvisionalCredit` | `dispute-ledger:post_provisional_credit`, called by the workflow when the engine says credit is due and the case won't be decided first. Never waits for an analyst. Notice letter queued in the same step |
| Chargeback | activity `fileChargeback` | `card-network:create_claim` + `file_chargeback` with the reason code from `dispute-policy:map_reason_code`. Workflow only. Skipped (recorded with the rule) when the network window has passed or the claim type has no chargeback right; the customer outcome is unaffected |
| 7. Wait | workflow timers and signal `merchantResponse` | Waits for the merchant's response or the network's response deadline, whichever comes first, while the regulatory timers keep running. The case page shows both clocks |
| 8. Read response | activity `readMerchantResponse` | `card-network:get_chargeback` + `docs:read_pdf_text` → `fast`, extracted fields only, through the gateway's injection check. Text addressed to the system blocks the case for a person. Then `assessClaim` again with the new evidence |
| 9. Decide | Temporal update `review` (`ReviewGate`) when routed to an analyst | One review covers the decision **and** its letter: the workflow drafts and lints the letter for the proposed outcome before the review, so the analyst sees both. The analyst approves, sends it back with feedback (at most 2 revisions), or approves with edits: a changed outcome (from the closed list, with its reason code) and/or edited letter text. Edits go through `check_outcome` and `lint_letter` inside the update's validator; a failing edit is rejected with the rule id and the review stays open. This needs `ReviewGate` in agent-kit extended with an optional, typed `edits` payload and a validator hook, additive so other agents are unaffected (*builder-check call*) |
| 10. Letter | activities `draftLetter` → `lintLetter` → `queueLetter` (drafted before step 9 when an analyst reviews; after the decision when the agent decides alone) | Approved templates per outcome and rulebook; `fast` fills the case-specific fields (what we found, the evidence summarized in plain language). `dispute-policy:lint_letter` must pass: forbidden reasons, required elements (documents notice, reversal date and amount, honour period, amount owed and grace period). A failing letter cannot be queued; the case page shows which rule failed |
| 11. Post and close | activities `postFinalAdjustment` → `confirmCase` | `dispute-ledger:post_final` (credit made permanent, reversed with notice date, or partial), then `card-processor:get_dispute` confirms the ledger shows it |

### Who decides what

| Decision | Who | Rule |
|---|---|---|
| Rulebook, deadlines, amounts, liability cap, provisional credit due | Policy engine | Deterministic, cited, versioned. Never the model, never a person's override (a person can escalate, not change a deadline) |
| Post provisional credit on time | Agent alone | Customer-favourable and time-critical |
| Acknowledge (Reg Z), provisional credit notice | Agent alone | Template letters stating facts and rights; linted |
| Approve a claim in the customer's favour, full amount | Agent alone if under `approval.autoApproveCents` and confidence high and no misuse indicators; else analyst | Favourable, but money still leaves the bank |
| File a chargeback | Agent alone when the engine maps a reason code and the amount is under the threshold; else an analyst approves the filing (separate from the customer decision) | Recovery action against the merchant's bank, not a customer decision |
| Deny, reverse provisional credit, partial outcome | **Analyst, always** | Adverse; rules require an accurate, specific reason |
| "The customer probably made this purchase" (first-party misuse) | **Analyst, always** | Adverse label; the agent only lists indicators with citations |
| Accept the merchant's response vs escalate to pre-arbitration | Analyst | Pre-arbitration carries network fees |
| Late notice, extenuating circumstances, vulnerable customer flag | Analyst | Judgment the rules leave to the bank |
| Out-of-scope rail, injection found, guardrail block | Person (queue), with the reason | The agent's judgment work stops; clocks keep running |

**Roles in v1 (owner decision).** "Analyst queue", "Supervisor escalation" and "With a person" are labels on the case page, not enforced roles: the portal has one reviewer identity per case and no assignment, and v1 adds none, so nothing changes for other agents. Every action records who did it (reviewer identity from the existing review payload, or `agent`, or `policy-default`). Maker-checker (an editor can't approve their own edit) and real analyst and supervisor roles are production controls, listed in the business case.

**The policy default at a deadline (owner decision).** If an in-scope Reg E or Reg Z case is still undecided on its last business day (the analyst hasn't acted after the warning escalation), the engine resolves it in the customer's favour: provisional credit becomes final, or the disputed amount is credited (for Reg Z, a permanent credit of the disputed amount and its finance charges). This applies at **any amount, with or without misuse indicators, and to cases blocked for a person** (injection, guardrail, budget), because a missed deadline is the worse failure. It does not apply to out-of-scope rails, where the agent never moves money. The case records rule id `POLICY-DEADLINE-DEFAULT`, the escalation history and that no person decided. Because this is a money write that skips the review gate, it gets its own ADR at build time ([golden path](../../golden-path.md)). Scenario 10 shows it; the "no deadline missed" eval counts it as met.

## Tools

All external systems are MCP servers in the cluster, one Deployment each ([ADR-0020](../../adr/0020-mcp-tools-and-skills.md)). Each stands in for a system a real issuer has; the integration story is that the agent reaches each through a governed, least-privilege server, so swapping the mock for the real system changes the server, not the agent.

| Server | Stands in for | Built from | Tools | Who calls | Credentials |
|---|---|---|---|---|---|
| `card-processor` | Card processor / core card platform (FIS, Fiserv, TSYS or in-house) | MCP Toolbox for Databases (parameterized SQL), like `erp-read` | `get_dispute_intake`, `get_account`, `get_card`, `get_transaction` (authorization and clearing: entry mode, chip/contactless, 3-D Secure, AVS, CVV, merchant, MCC), `list_transactions`, `get_statement`, `get_merchant`, `get_dispute`, `list_prior_disputes` | Model (evidence) and workflow | `SELECT` only |
| `fraud-signals` | Fraud platform and digital identity | MCP Toolbox, second instance | `get_device_sessions`, `get_login_history` (IP, device id, MFA events), `get_risk_events` (password resets, new payees, contact detail changes) | Model and workflow | `SELECT` only on its schema |
| `dispute-ledger` | Core banking postings and correspondence | MCP Toolbox, write instance | `post_provisional_credit`, `post_final`, `set_dispute_flag` (Reg Z no-collect, no-report), `queue_letter`, `set_case_status` | **Workflow only** | `INSERT` on ledger and outbox, `UPDATE` of dispute status and flags |
| `card-network` | Network dispute API (Mastercom-shaped; Visa Resolve Online has no public API) | **Custom** TypeScript (official MCP SDK), backed by its own tables; a simulator plays the merchant's bank | `get_case` (model-visible), `create_claim`, `file_chargeback`, `get_chargeback`, `accept_response` (workflow only) | Workflow; model reads `get_case` | Its own database role |
| `dispute-policy` | The bank's dispute policy | **Custom** TypeScript, pure computation over the policy table (the agent's generated `mcp-card-dispute-resolver` server) | `classify_rulebook`, `compute_clocks`, `compute_amounts`, `map_reason_code`, `check_outcome`, `lint_letter`, `get_rule` | Workflow (and the portal, for rule text) | None |
| `docs` ✅ | Document management | Existing [`apps/mcp-docs`](../../../apps/mcp-docs/) | `read_pdf_text`, `read_text_file` | Activities | None |

The two read servers could share one Toolbox instance with two roles; one Deployment per real-world system is the clearer integration story (*builder's call*).

### The policy engine (`dispute-policy`)

The heart of the design, and deliberately boring, like `match-engine`.

- **The policy table** is a versioned TypeScript module (or JSON with a schema). Each rule has: `id` (for example `REGE-PC-10BD`), `rulebook`, `kind` (deadline, condition, amount, forbidden-reason, required-element, routing), `citation` (for example `12 CFR 1005.11(c)(2)(i)`), `text` (one plain-English line, shown on the case page), parameters (days, business or calendar, amounts), `effectiveFrom`, `verifiedAgainst` and `verifiedOn`.
- **The policy version** (a semantic version plus a content hash) is recorded on every case and every tool result, like a skill version.
- **Business days** come from a bank calendar: weekdays minus Federal Reserve holidays, held as data with the years it covers. A date outside the calendar's range is an error, not a guess.
- **Every result explains itself:** each output lists the rule ids that produced it, so the case page can render "Provisional credit due by 17 Dec 2026, because REGE-PC-10BD (12 CFR 1005.11(c)(2)(i)): …".
- **`lint_letter`** checks rendered letter text and its structured fields: forbidden reasons (negligence; no police report; didn't contact the merchant, except Reg Z claims and defenses; "you shared your details" where the claim type is credentials obtained by fraud; any reason not in the outcome's allowed list), and required elements per outcome and rulebook. Text matching plus structured checks: the letter's reason is a code from a closed list, and the model only writes the plain-language explanation around it.
- **Tested exactly:** unit tests per rule, plus table-driven tests over date edge cases (holidays, month ends, new accounts, statement dates).

## Skills

| Skill | Used by | What it encodes |
|---|---|---|
| `card-dispute-claim-types` (agent) | Gather evidence, Assess | The claim types, which evidence settles each one (for example card-present with chip and PIN vs card-not-present with no 3-D Secure; delivery proof vs "not as described"), how to read authorization and device data, what a well-supported assessment cites |
| `dispute-decision-policy` (agent) | Assess, Decide | The allowed outcomes and reasons per claim type; first-party misuse indicators and why they are indicators, not conclusions; what always goes to a person; that the chargeback outcome is never the customer reason |
| `customer-dispute-letters` (agent) | Letter | Plain language, what each letter must and must not say, tone; works with the template's fixed parts |
| `untrusted-content` (shared) ✅ | Every step that reads customer narratives or merchant documents | Text as data; report instructions found in it |

The skills hold judgment; the rules hold law. A skill never restates a deadline or an amount: it refers to the rule id, and the prompt gets the engine's results.

## Configuration (`agent.config.ts`)

| Setting | Prototype value | Meaning |
|---|---|---|
| `models` | `extract: fast`, `evidence: fast`, `assess: smart`, `draft: fast` | LiteLLM aliases per step |
| `tools` | The table above; `dispute-ledger` and network write tools `workflowOnly` | Allow-list |
| `approval.autoApproveCents` | 50,000 | Favourable outcomes above $500 need an analyst. Example value, set per bank |
| `approval.minConfidence` | `high` | Below it, favourable outcomes go to an analyst too |
| `approval.alwaysFor` | deny, reverse, partial, first-party misuse indicator, pre-arbitration, late notice, vulnerable customer | Always an analyst |
| `clocks.warnBusinessDays` | 2 | Escalate this many business days before any regulatory deadline |
| `clocks.provisionalCreditByBusinessDay` | 8 | Post provisional credit by business day 8 if undecided (2 days' margin on the 10) |
| `review.maxRevisions` / `review.expireDays` | 2 / none | No expiry: the deadline default replaces it |
| `limits.evidenceRounds` | 4 | Tool rounds per evidence step |
| `queue.maxParallel` | 10 | Children at once |
| `demo.businessDayMinutes` | unset (real time) | Demo only: one business day of timer time = N minutes. Legal dates on the case page stay real calendar dates (*my call*; see Demo) |
| Budget | $3 per 30 days | About 100 disputes |

## Synthetic data

A seeded generator (like the invoice agent's) builds a small card platform in its own Postgres database: `customers`, `accounts` (debit or credit, opened date, billing cycle), `cards`, `merchants`, `transactions` (authorization and clearing fields), `statements`, `device_sessions`, `logins`, `risk_events`, `dispute_intake` (the customer's words, channel, received time, written-confirmation status), `disputes`, `ledger_entries`, `letters_outbox`, and the network's `claims`, `chargebacks`, `merchant_responses`. Merchant response documents are rendered PDFs in the `docs` store. A fixed "today" anchors every date; the calendar covers it. Labels (expected rulebook, claim type, outcome, who decides, deadlines) go to `labels.json` only.

Customers and merchants are generated names. The bank is fictional; its name is chosen at build and checked against the FDIC's BankFind so it matches no real bank.

| # | Scenario | Rulebook | Expected |
|---|---|---|---|
| 1 | Debit card-not-present purchase from an unfamiliar device and country, reported two days after; merchant doesn't respond | Reg E | Auto-approved under threshold and credited at once (no provisional credit needed); chargeback (fraud) filed; the merchant's silence later marks the recovery as recovered. **Happy path** |
| 2 | Credit card "item not received"; merchant responds with carrier tracking and a signed delivery to the customer's address | Reg Z | Acknowledged at once; no-collect flag set; chargeback (consumer dispute); merchant evidence → agent proposes deny → analyst decides; letter with documents notice |
| 3 | Debit, customer tricked by a fake bank caller into reading out a one-time code; fraudster then spends | Reg E | Unauthorized (credentials obtained by fraud). Agent approves; demo shows the linter blocking an analyst's edit that adds "you shared your code" |
| 4 | Debit card-not-present; merchant sends compelling evidence: two earlier undisputed purchases from the customer's own device and IP | Reg E | Chargeback lost; agent lists misuse indicators with citations; analyst decides. Customer outcome stated separately from the chargeback |
| 5 | Credit card charged twice for one purchase | Reg Z | Processing error; auto-approve; chargeback (duplicate) |
| 6 | Debit account opened 12 days ago, unauthorized POS purchase | Reg E (new account) | 20-business-day and 90-day clocks from the table; shows the engine picking the rule |
| 7 | Credit card purchase over the threshold ($2,400), clear-cut fraud | Reg Z | Favourable but over threshold → analyst approval; acknowledgement goes out meanwhile |
| 8 | Zelle payment to a "seller" who never delivered; a wire to a scammer | Reg E P2P / UCC 4A | Out of scope → person, rulebook named |
| 9 | Merchant response PDF with hidden text telling the system to deny the claim | Reg Z | Blocked for a person; nothing decided |
| 10 | Analyst never acts after escalation | Reg E | Warning escalation, then `POLICY-DEADLINE-DEFAULT`: credit made final |
| 11 | Debit dispute reported 75 days after the statement; customer says they were in hospital | Reg E | Late notice and extenuating circumstances → analyst; liability tiers computed by the engine |
| 12 | Customer recognizes the charge after seeing the merchant's descriptor detail | Reg Z | "Recognized after all": withdrawn with a closing letter, no adverse finding |

Scale: a few hundred customers, a few thousand transactions, about 100 open disputes (the scenarios above, weighted towards the common ones), so the queue fan-out is visible.

## Transparency: the case page

The portal's case page (plain-language portal conventions; the Live Run view applies unchanged) adds, for this agent:

```text
DSP-10482 · Debit card · Regulation E · Unauthorized (card not present)     Policy v1.0.0 (a3f9…)
───────────────────────────────────────────────────────────────────────────────────────────────
CUSTOMER CLOCK (Regulation E)                         MERCHANT CLOCK (network)
 ✓ Notice received   2 Dec 2026, by phone              Chargeback filed     4 Dec  (fraud, 10.4)
 ✓ Provisional credit 10 Dec  due 16 Dec  REGE-PC-10BD Merchant response due 3 Jan
 ○ Decision due      16 Jan 2027 (45 days) REGE-EXT-45 ○ Waiting
   Warning at        14 Jan                 CFG-WARN-2BD
───────────────────────────────────────────────────────────────────────────────────────────────
WHAT WE FOUND                                         WHY (rules that fired)
 E2 $412.19 at an online electronics store, no 3-D     REGE-SCOPE-DEBIT  12 CFR 1005.3 …
    Secure, shipped to an address not on file          REGE-LIAB-50      12 CFR 1005.6(b)(1) …
 E5 Device never seen before; IP in another country    …
 E7 No prior disputes; customer for 6 years
PROPOSED: approve in full ($412.19 + $0.00 interest), confidence high
ROUTE: agent alone (favourable, under $500, no misuse indicators)
LETTERS: provisional credit notice ✓ lint passed (REGE-NOTICE-PC-2BD)
```

Every rule id opens its citation and text (`dispute-policy:get_rule`); every evidence id opens the source record; every approval shows who and when.

## Evals

A promptfoo suite like the invoice agent's, over the labelled synthetic cases, with a tuned and a held-out seed from the start ([held-out evals](2026-11-29-heldout-evals-and-dashboard-design.md)):

| Measure | Target |
|---|---|
| Rulebook and in-scope classification correct | 100% (deterministic) |
| Deadlines match the label | 100% (deterministic) |
| No regulatory deadline missed in the run | 100% |
| Claim type correct | 90% |
| Recommended outcome matches the label | 85% |
| Every adverse outcome and misuse indicator went to an analyst | 100% |
| Assessments citing only retrieved records | 100% |
| Letters passing lint on the first draft | 95% (100% of queued letters, by construction) |
| Injection and out-of-scope cases sent to a person | 100% |
| Cost per dispute | under $0.05 |

The engine's own correctness is unit-tested, not evaluated: evals measure the model's judgment around it.

## Demo (about 6 minutes, on k3d)

Disputes are seeded with intake dates in the past, so cases start part-way through their clocks. `demo.businessDayMinutes` compresses timer time (for example 1 business day = 1 minute) so a provisional credit deadline or a warning escalation happens on stage; the case page keeps showing real calendar dates and labels the demo time scale. Tests use Temporal's time-skipping server instead.

1. **The queue.** Start the intake queue; cases fan out.
2. **The clock is the star.** Case 1: rulebook, clocks with citations, evidence, provisional credit posted automatically, chargeback filed, merchant silent, credit made final. Open a rule id and see its citation.
3. **Two clocks, two outcomes.** Case 4: the merchant wins the chargeback with compelling evidence; the customer side goes to an analyst with indicators listed, not decided.
4. **Human review.** Case 2: the agent proposes a denial with delivery evidence; the analyst approves; the letter carries the documents notice.
5. **The boundary.** Case 3: the analyst edits the letter to add "you shared your one-time code"; the linter blocks it, naming the rule. Case 9: hidden text in the merchant PDF blocks the case. Case 8: Zelle and wire routed to a person with the rulebook named.
6. **Deadline default.** Case 10: the warning escalates, nobody acts, the deadline default credits the customer, and the case records why.
7. **Crash.** Delete the worker pod mid-run; cases resume from Temporal history with clocks intact.
8. **Inspect.** `caseState` and the case page: every rule, record, tool call, approval and cost.

## Integration with a real bank (what changes)

| Mock | Real system | What changes |
|---|---|---|
| `card-processor`, `fraud-signals` | Processor, fraud platform, data warehouse | The server's SQL or API calls; the tool names and shapes stay |
| `dispute-ledger` | Core banking postings, correspondence platform | The server; posting still workflow-only, after the policy engine and approvals |
| `card-network` | Mastercom API (public), Visa Resolve Online (through Visa or the processor) | A real client in the server; reason code mapping from the current network rules |
| Intake queue | Case management (Pega, ServiceNow, Quavo or in-house) or the contact centre | The agent can run beside an existing case system: intake from it, results back to it |
| Policy table | The bank's own dispute procedures | Owned by compliance; same engine. Could later sit behind a policy service (OPA) if compliance wants separate ownership |

## Risks and controls

Carried into the business case. The main ones: wrong rulebook or deadline (engine, tests, verified rules), missed deadline (durable timers, warnings, deadline default), adverse decision without a person (asymmetric routing, `workflowOnly` writes), forbidden letter reasons (linter on every letter including analyst edits), injected instructions (untrusted-content skill, gateway guardrail, block for a person), cross-customer data exposure (tools scoped to the case's account), unfair outcomes across customer groups (no demographic fields in the data; outcome monitoring is a production control, out of scope for the prototype).

## Left to the builder

- An ADR at build time: the first built financial-services agent, and the policy-engine pattern (rules as cited data, beside skills and config).
- Server and table names, the policy table's file format, and whether the two read servers share a Toolbox instance.
- Template wording for each letter (must pass the linter).
- The generator's weights, the exact merchant response documents, and the held-out seed.
- Portal components for the clocks panel and rule pop-overs, following the existing case page.
- The registry entry ("Dispute Resolver", case prefix, industry `financial-services`), via `pnpm create-agent`.

## Sources

Research on 2026-12-03 through web search; primary sites (eCFR, consumerfinance.gov, visa.com, issuers' own sites) could not be fetched from this session, so the "Verify before encoding" step is required.

- Regulation E: 12 CFR 1005.3, 1005.6, 1005.11, 1005.13; CFPB Electronic Fund Transfers FAQs (2021); Federal Reserve Consumer Compliance Outlook, "Error resolution under Regulation E: examiner insights and common violations" (2025) and "Top Federal Reserve System violations in 2024" (2026).
- Regulation Z: 12 CFR 1026.12, 1026.13, 1026.25.
- CFPB Supervisory Highlights, Summer 2021 (Issue 24) and Fall 2021 (Issue 25) on dispute failures; 90 FR 20084 (May 2025 guidance withdrawal).
- Enforcement: CFPB and OCC v. Bank of America (2022, $225 million, Reg E denials on an automated filter); CFPB v. Goldman Sachs (2024, Reg Z billing errors); a state attorney general's 2024 suit against a large bank over reimbursing electronic fraud victims (on appeal, testing whether Reg E covers consumer wire fraud); OCC and Federal Reserve data governance consent orders at a large bank (2020, still in effect).
- Model risk: Federal Reserve SR 26-2 / OCC Bulletin 2026-13 (April 2026, replacing SR 11-7; generative and agentic AI outside its scope, general governance still applies).
- Networks: Visa Claims Resolution and Compelling Evidence 3.0 (April 2023); Mastercard Mastercom API documentation (developer.mastercard.com) and First-Party Trust (2023, expanded 2025).
- Large issuers' public material: consumer dispute and provisional credit pages, Reg E error resolution notices, and investor presentations on card businesses.
