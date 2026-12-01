# Starter

Decides purchase requests. It reads a request through MCP tools, has the `smart` model propose approve or reject with the fields it relied on, routes the proposal by rules in code, and records the decision once the rules let it through or a person approves it. Why this agent: [business case](business-case.md).

This agent was scaffolded from the repository's agent template. The flow, the rules and the tests are real; the data is synthetic, served by the stub MCP server `mcp-starter`. Replace the parts listed under [What to change first](#what-to-change-first) to make it yours.

## How it works

```mermaid
flowchart LR
  read["1 Read item<br/>activity readItem<br/>starter:get_item"] --> propose["2 Propose<br/>activity proposeOutcome<br/>smart + starter-policy"]
  propose --> route{"3 Route<br/>rules in route.ts"}
  route -->|no person needed| record["5 Record decision<br/>activity recordDecision<br/>starter:record_decision"]
  route -->|a person must approve| review["4 Review<br/>ReviewGate"]
  review -->|approve| record
  review -->|send back with feedback| propose
  review -->|escalate, or no answer in time| done([Case ends, nothing written])
```

| Step | Runs as | Model / tool |
|---|---|---|
| 1. Read item | activity `readItem` | `starter:get_item`, called by the workflow |
| 2. Propose | activity `proposeOutcome` | `smart`, structured output checked against `Proposal` in [`schemas.ts`](src/schemas.ts); the `starter-policy` skill is in the prompt |
| 3. Route | workflow code ([`route.ts`](src/route.ts)) | Rules from [`agent.config.ts`](src/agent.config.ts): amounts at or above the threshold, the listed categories and every rejection need a person |
| 4. Review | Temporal update `review` (`ReviewGate`) | A person approves, sends it back with feedback for a revised proposal, or escalates. No decision in time: `expired` |
| 5. Record | activity `recordDecision` | `starter:record_decision`, workflow only (the model never sees it). Idempotent by case id, so a retry is safe |

A prompt-injection guardrail block from the gateway ends the case as `blocked`, with nothing written. Every result records the prompt version (`PROMPT_VERSION` in [`src/prompts/index.ts`](src/prompts/index.ts)) and the skill versions it used.

## Tools

| Tool | Who calls it | What it does |
|---|---|---|
| `starter:get_item` | Workflow | One request: requester, amount in cents, category, text |
| `starter:list_items` | Allow-listed, not used yet | The ids of all requests |
| `starter:record_decision` | **Workflow only** | Records the decision for a case id |

The allow-list is `tools` in [`agent.config.ts`](src/agent.config.ts). The agent reaches its server only through MCP: its own `Item` schema in [`schemas.ts`](src/schemas.ts) mirrors what `get_item` returns.

## Skills

| Skill | Used by step | What it encodes |
|---|---|---|
| [`starter-policy`](skills/starter-policy/SKILL.md) | Propose | When a request fits its category's purpose, when it has no business reason, and which fields to cite |

Rule values (the approval threshold, the categories that always need a person, review days) live in `agent.config.ts`, not in the skill.

## What to change first

1. **The business case.** Fill in [`business-case.md`](business-case.md): who the users are, what it costs today, what success means.
2. **The tools.** Point `tools` in `agent.config.ts` at your own MCP servers, or replace the stub server's tools with yours. Keep write tools in `workflowOnly`.
3. **The schemas.** Change `Item` and `Proposal` in `src/schemas.ts` to your records and your decision.
4. **The policy.** Rewrite `skills/starter-policy/SKILL.md` (bump its `version`), and the prompt in `src/prompts/index.ts` (bump `PROMPT_VERSION`).
5. **The rules.** Set the thresholds in `agent.config.ts` and the routing in `src/route.ts`: what a person must approve.
6. **The tests.** Update `test/` as you go; `pnpm test` runs them with no models and no network.

## Tests

- `test/route.test.ts`: the routing rules.
- `test/workflow.test.ts`: the workflow on Temporal's time-skipping test server, activities mocked.
- `test/activities.test.ts`: the activities against the stub MCP server in memory and scripted models: the allow-list, the skill in the prompt, schema checks, guardrail blocks and safe retries.
