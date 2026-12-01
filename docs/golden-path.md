# Golden path: add an agent in five minutes

`pnpm create-agent` gives you a new agent that already follows this repo's patterns. It runs end to end on k3d, shows up in the portal, and passes `pnpm test` before you change anything. The decision behind it is in [ADR-0023](adr/0023-golden-path-starter-template.md).

## The five minutes

1. **Scaffold.** From the repo root:

   ```bash
   pnpm create-agent vendor-onboarding --industry general --title "Vendor Onboarding"
   ```

   `--industry` defaults to `general` and must be an existing `agents/<industry>/` folder. `--title` defaults to the name in title case. Add `--dry-run` first to see every file it would create and every line it would change. It writes nothing.

   The command runs every check before it writes anything. If a check fails, it stops and changes nothing. It refuses a name that is badly formed or already taken: an agent or MCP server folder, a registry id, a task queue, a case prefix that overlaps another, a workspace package (`@agents/<name>` or `@agents/mcp-<name>`, so not `api`, `worker` or `web`), or a name whose generated identifiers (`<name>Config`, `<Name>Case` and the like) already exist in a file it wires (so not `invoice`). A missing wiring marker stops it too.

2. **Test.** `pnpm install && pnpm test`. No model calls, no cluster, no hand edits.

3. **Run on k3d.** `scripts/local/apply-k8s.sh` (set-up steps are in the [runbook](RUNBOOK.md)). It builds the agent's stub MCP server image and gives the agent its own LiteLLM key and budget.

4. **Start a case.** Open the portal at http://localhost, open the agent's page, and press **Start Sample Case**.

5. **Approve.** The case reads the sample item, proposes an outcome, and waits at the review gate. Approve it in the portal and watch it record the decision. Live Run shows each step.

## What you get

| Where | What |
|---|---|
| `agents/<industry>/<name>/` | The agent: workflow, activities, schemas, prompt, skill, rules, tests, evals, README and `business-case.md` |
| `apps/mcp-<name>/` | A stub MCP server with synthetic data: `get_item`, `list_items`, and `record_decision` (in memory, lost on restart) |
| `platform/mcp/<name>/` | Its Kubernetes manifests |
| `apps/web/src/domain/<name>.tsx` | The case sheet the portal shows |
| `apps/web/public/avatars/<name>.svg` | A neutral avatar (your own copy to replace) |
| Wiring | Worker, API registry and sample-case route, Live Run graph, LiteLLM budget, apply scripts, both overlays |

## What the starter teaches

The starter reviews a purchase request against a written policy and records the decision. The loop is: **read** (a tool through the allow-listed MCP client), **propose** (the `smart` model, output checked against a schema), **route** (a plain rule in code, no model), **review gate** (a person approves, sends it back or escalates), **write** (only the workflow, never the model).

Some details worth knowing:

- Every tool call is recorded in the case state, so the portal can show an audit trail.
- A gateway guardrail block ends the case as `blocked`, with nothing written.
- Invalid input fails the case with `InvalidInput`.
- Model output that fails its schema is retried like the other agents' (Temporal owns retries).
- The route records reason codes (`over_amount`, `category_<category>`, `proposed_rejection`), and the generated registry entry gives the portal plain words for each in its `reasons` map. Change both together.
- The person who approves, sends back or escalates is kept in `state.reviewer`, and the recorded note carries the rationale and who approved it.

## What to change first

The [starter README](../templates/agent/README.md) lists these in order. In short:

1. Fill in `business-case.md`: users, cost today, what success means.
2. Replace the stub tools with yours (or point `tools` in `agent.config.ts` at existing MCP servers). Keep write tools in `workflowOnly`.
3. Change `Item` and `Proposal` in `src/schemas.ts`.
4. Rewrite the policy skill and the prompt, and bump `version` and `PROMPT_VERSION`.
5. Set the routing rules in `agent.config.ts` and `src/route.ts`.
6. Update the tests, the eval sets, and the portal sheet and avatar.
7. Add the agent's row to its industry README (the generator does not edit free-form markdown).

## Planned agents

A "Coming soon" agent can be built in place. If `agents/<industry>/<name>/` holds only `business-case.md` (and optionally `README.md`), run `pnpm create-agent <name> --industry <industry>`. The generator keeps your files and the registry entry's name, purpose, pattern, blurb, avatar and vocabulary, and switches the entry to built. A folder with any other file in it is refused. Run it with another `--industry` and the error names the right one.

## Run the evals

`scripts/local/agent-evals.sh agents/<industry>/<name> [tuned|heldout|all]` runs the agent's promptfoo suite against k3d and writes `evals/RESULTS.md`. It costs cents with real models. With `LOCAL_MODELS=mock` it is free and checks only the plumbing.

The held-out set's `heldOutSince` in `evals/sets.json` is the date you scaffolded the agent. Eval runs use workflow ids that start with `eval-`, not the case prefix, so they do not appear as cases in the portal.

## Paved road and off-road

The paved road is the [Rules in `agents/README.md`](../agents/README.md#rules): deterministic workflows, models only through LiteLLM by alias, allow-listed tools, Temporal owns retries, invalid input fails the run, evals live with the agent. The starter already follows all of them.

You can change freely: the domain, schemas, prompt, skill, rules, thresholds, stub data, sheet and avatar.

You need an ADR first (copy [`adr/template.md`](adr/template.md)) for:

- a new kind of external access (a new network destination, credentials, or a cloud permission for an agent);
- a write that does not go through the review gate, or a write tool offered to the model;
- a change to the rules above.

## Owner follow-ups

These files are control paths. Cloud sessions and the generator do not edit them. The repo owner makes these changes in a pull request.

**1. `CLAUDE.md`, Layout section.** Add a line for the new top-level folder:

```text
- `templates/`: the golden path (ADR-0023): `agent` (the live starter agent) and `mcp-server` (its stub tool server), real workspace packages that `pnpm create-agent` copies.
```

**2. `.github/workflows/evals-weekly.yml`: add each new agent's suite.** The workflow runs the research suite like this, and a new suite follows the same pattern. For an agent at `agents/general/vendor-onboarding`:

- In `workflow_dispatch.inputs.suites`, extend the description and `options`:

  ```yaml
  description: "Which suites: all, or one of invoice, research, cve, vendor-onboarding."
  options: [all, invoice, research, cve, vendor-onboarding]
  ```

- Add a step after the research one:

  ```yaml
        - name: Run the vendor-onboarding evals
          if: (env.SUITES == 'all' || env.SUITES == 'vendor-onboarding') && !cancelled()
          run: |
            rm -f agents/general/vendor-onboarding/evals/RESULTS.md
            scripts/local/agent-evals.sh agents/general/vendor-onboarding
  ```

- Add `agents/general/vendor-onboarding/evals/RESULTS.md` to the `for results in ...` list in "Publish results" and to `path:` in the upload step.
- In "Check targets", add a line after the research one. Check the first heading of the new report's measures and the heading after them (`## Measures` and `## Misses` in the starter's report):

  ```bash
  [[ "$SUITES" == all || "$SUITES" == vendor-onboarding ]] && check agents/general/vendor-onboarding/evals/RESULTS.md "Measures" "Misses"
  ```

