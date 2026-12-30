# `ship`: how a repo deploys

`scripts/ship.mjs` lists the repo's components and calls `runShip()` from `scripts/ship-lib.mjs`.

| Command | Does |
|---|---|
| `ship` | Deploys everything from a laptop. Needs a clean, current `main` |
| `ship --only <component>` | Deploys one component |
| `ship --plan --base <sha\|none>` | Prints the components changed since `<sha>`; deploys nothing |
| `ship --ci --base <sha\|none>` | Deploys those components without prompts |

`none`, or a base git can't read, means everything changed.

A component:

| Field | Meaning |
|---|---|
| `name`, `paths` | Path prefixes (strings) or patterns (RegExp). Test files never count |
| `check` | Fail early, before anything changes: tokens |
| `prepare` | Restore point, then migrations |
| `deploy` | Required. Call `noteRollback` first |
| `after` | Idempotent seeds |
| `live` | Returns the commit that is live. Polled for 60 seconds until it is this one. Required unless `phone` |
| `phone: true` | Deploys last, after every live check has passed |
| `manual: true` | Deployed only with `--only` |

Phases run in that order across all components, and the first failure stops the run. The result,
restore point and undo commands go to the log and the GitHub run summary.
