# MCP servers

Tools that agents call run here as MCP servers in the cluster ([ADR-0020](../../docs/adr/0020-mcp-tools-and-skills.md)): one Deployment, Service and ServiceAccount each, Streamable HTTP on port 8080 at `/mcp`, reachable only from the agent worker. Agents reach them through the allow-listed client in [agent-kit](../../packages/agent-kit/).

| Server | Built from | Tools | Credentials | Used by |
|---|---|---|---|---|
| `mcp-erp-read` | MCP Toolbox for Databases 1.15.0, [`erp-read/tools.yaml`](erp-read/tools.yaml) | `get_invoice`, `get_purchase_order`, `list_vendor_purchase_orders`, `get_receipts`, `get_vendor`, `get_item`, `get_contract_prices`, `get_invoice_history`, `search_vendor_messages`, `list_open_exceptions` | Postgres role `erp_reader`: SELECT only (Secret `pg-erp-reader`) | [Invoice Exception Resolver](../../agents/general/invoice-exception-resolver/), `mcp-match-engine` |
| `mcp-erp-write` | MCP Toolbox for Databases 1.15.0, [`erp-write/tools.yaml`](erp-write/tools.yaml) | `post_resolution`, `queue_message`, `set_invoice_hold` | Postgres role `erp_writer`: insert resolutions and outbox messages, update invoice and exception status only (Secret `pg-erp-writer`) | Same agent, **workflow only** |
| `mcp-finops-read` | MCP Toolbox for Databases 1.15.0, [`finops-read/tools.yaml`](finops-read/tools.yaml) | `get_coverage`, `compare_periods`, `daily_cost`, `top_resources`, `get_resource`, `get_utilization`, `get_commitments`, `get_owners`, `unattributed_cost`, `find_idle_resources`, `find_weekend_idle`, `find_rightsizing`, `estimate_savings`: governed, parameterized queries over the synthetic FOCUS bill; no free-form SQL; dimensions, metrics and actions from fixed lists checked in SQL | Postgres role `finops_reader`: SELECT only (Secret `pg-finops-reader`) | [FinOps Cost Sentinel](../../agents/technology/finops-cost-sentinel/) |
| `mcp-finops-read` on BigQuery (opt-in component, [`finops-read/bigquery/`](finops-read/bigquery/)) | MCP Toolbox for Databases, BigQuery source, [`finops-read/bigquery/tools.yaml`](finops-read/bigquery/tools.yaml) | The same 13 tools over views of our own Cloud Billing export ([`setup.sql`](finops-read/bigquery/setup.sql)); utilization-based tools return no rows there | Its Kubernetes ServiceAccount, through Workload Identity Federation: BigQuery Data Viewer on dataset `finops`, Job User (`scripts/gcp/finops-bigquery.sh`). Not yet run | Same agent |
| `mcp-finops-write` | MCP Toolbox for Databases 1.15.0, [`finops-write/tools.yaml`](finops-write/tools.yaml) | `record_answer`, `record_recommendation`, `set_recommendation_status` (idempotent) | Postgres role `finops_writer`: insert answers and recommendations, update a recommendation's decision only; cannot read the bill (Secret `pg-finops-writer`) | Same agent, **workflow only** |
| `mcp-docs` | Custom, [`apps/mcp-docs`](../../apps/mcp-docs/) | `list_directory`, `read_text_file`, `read_pdf_text`, `read_media_file` | None. The synthetic document store is built into the image | Same agent |
| `mcp-match-engine` | Custom, [`apps/mcp-match-engine`](../../apps/mcp-match-engine/). **HorizontalPodAutoscaler, 1–10 replicas on CPU** | `run_match`, `check_duplicate`, `compute_adjustment` | None. Reads ERP data through `mcp-erp-read` | Same agent (workflow and activities) |
| `mcp-osv` | Custom, [`apps/mcp-osv`](../../apps/mcp-osv/) | `scan_lockfile`, `get_vulnerability`, `choose_fix_version`, `get_release_notes` | None. Calls only `api.osv.dev` and `registry.npmjs.org` over https (checked in its own fetch). `OSV_FIXTURES_DIR=/app/fixtures` replays the recordings built into its image instead (evals only) | [CVE Remediator](../../agents/technology/cve-remediator/) |
| `mcp-github` | Custom, [`apps/mcp-github`](../../apps/mcp-github/), pinned to one repository (ConfigMap `mcp-github-settings`) | Reads: `get_file_contents`, `search_code`, `list_commits`, `get_pull_request`, `get_main_sha`, `find_issue`. Writes: `create_branch`, `push_files`, `create_pull_request`, `add_issue_comment`, `create_issue` | A fine-grained token on the fleet repository only, contents, pull requests and issues read/write (Secret `mcp-github-token`, from `.env` or Secret Manager `fleet-github-token`). Calls only `api.github.com` and `codeload.github.com` | Same agent; writes **workflow only**. Also the FinOps Cost Sentinel's change requests (`finops/` branches, workflow only) |
| `mcp-sandbox-runner` | Custom, [`apps/mcp-sandbox-runner`](../../apps/mcp-sandbox-runner/) | `check_diff_policy`, `run_tests` | The only server with a ServiceAccount token: a Role in namespace `sandbox` only (create, read and delete Jobs, list pods, read logs) | Same agent (activities) |

## match-engine: the deterministic part, and the part that scales

`match-engine` does the arithmetic so no model ever does: a three-way match of invoice, PO and receipts in integer cents with explicit tolerance rules (the lower of 2% and $50.00 by default; the agent passes its own policy per call), a duplicate check, and the amount for each resolution action (variance to accept, credit to request, amount to withhold). Findings carry the evidence a model needs to judge cause, such as whether the contract price on the invoice date supports a variance. The same input always gives the same output.

Tests: every one of the 96 seeded exceptions is classified into its labelled type with its labelled amount, and all 892 clean invoices match ([`engine.test.ts`](../../apps/mcp-match-engine/test/engine.test.ts)). Against the deployed server, through the real `erp-read` loader, all 96 labels agree as well.

It is stateless and CPU-bound, so it scales with a standard HPA: CPU request 100m, target 60% average, scale up by up to 4 pods every 15 seconds, scale down by 2 every 30 seconds after 2 minutes below target. `scripts/local/match-engine-load.sh` runs an in-cluster load test (a Job on the same image) and prints the HPA as it moves. One run on k3d, 24 concurrent sessions for 3 minutes:

| Time | CPU (share of request) | Replicas |
|---|---|---|
| 0:00 | 105% | 1 → 2 |
| 0:30 | 1,289% | 2 → 6 |
| 0:45 | 1,226% | 6 → 10 |
| 1:00 to 3:20 | 263–285% | 10 (the maximum) |
| after the load | 1% | 10 → 8 → … (down 2 pods every 30 seconds) |

24,321 `run_match` calls, 0 errors; throughput rose from about 108 to 144 calls a second as replicas came up, with p95 latency falling from 424 ms to about 220 ms. At 10 replicas CPU stayed above target, so the ceiling of 10 (and the namespace quota behind it) is what limited it, by design.

## sandbox-runner: untrusted code in throwaway Jobs

`run_tests` installs a service's dependencies and runs its tests, which is running code nobody reviewed. The runner never runs it itself: each call creates one Job in namespace `sandbox` ([`platform/sandbox`](../sandbox/)), waits for it and reads its logs. A finished Job stays until its TTL (10 minutes) removes it; the runner deletes only a Job it gives up on.

- **The Job.** Non-root, no capabilities, no service account token, read-only root filesystem with an `emptyDir` workspace, one active deadline of 900 s (install plus test budget) with a time budget for each step inside it, deleted by TTL, `runtimeClassName: gvisor` on GKE only. The namespace enforces the restricted Pod Security profile, and its quota allows 6 pods: 5 sandbox Jobs plus the egress proxy.
- **Two network phases.** The `prepare` init container fetches the repository at the case's commit from `codeload.github.com` and installs with `pnpm install --ignore-scripts` through `sandbox-egress`, a Squid proxy that allows CONNECT on 443 to `registry.npmjs.org` and `codeload.github.com` only and wants a password only that container's environment holds. The `test` container runs the tests with no usable network: a NetworkPolicy covers the whole pod, so it can connect to the proxy, but it gets 407 without the password. Sandbox pods have no DNS (`dnsPolicy: None`, the proxy's ClusterIP through `hostAliases`), so tests cannot leak data in DNS queries.
- **Output.** Logs are cut to a fixed size and decoded leniently; the test container hands back the changed files (`package.json`, the lockfile and any patched source, at most 1 MiB) for the pull request.
- **A Job that never starts** (quota, image pull) is given up at its deadline with a clear error and deleted. A pod that cannot be scheduled, or waits on `ImagePullBackOff` (or on `ErrImagePull` at two polls in a row), is given up at once.

`check_diff_policy` is plain code: a model-written patch may change only source files under `<service>/src/`, never tests, `package.json`, lockfiles, CI or `CODEOWNERS`, may not delete files or import a package the service does not already depend on, and stays within the agent's line limit.

None of this has run on a cluster yet. `scripts/local/sandbox-verify.sh` checks it on k3d once there is one: a real `run_tests` at the fleet's baseline, and Jobs that try to reach the network from each container.

## How they are secured

- **Least privilege per server.** Each ERP server has its own Postgres login, and the grants are in the seed SQL ([`sql.ts`](../../agents/general/invoice-exception-resolver/src/data/sql.ts)). `erp_writer` cannot read vendors, prices or messages at all. `mcp-github`'s token reaches one repository, and the server takes no repository argument. `mcp-sandbox-runner`'s token has rights in namespace `sandbox` only.
- **Network.** [`networkpolicies.yaml`](networkpolicies.yaml) lets only pods labelled `app.kubernetes.io/name: worker` reach `app.kubernetes.io/component: mcp-server` pods, plus two narrow paths: `mcp-match-engine` → `mcp-erp-read`, and the on-demand load test → `mcp-match-engine`. Postgres accepts `mcp-erp-read` and `mcp-erp-write` ([base policies](../k8s/base/networkpolicies.yaml)). A new Toolbox pod can restart once at start-up while the cluster programs its network policy; it then connects.
- **Host check.** Each server accepts only its own Service names and `localhost` (for `kubectl port-forward`) in the `Host` header, against DNS rebinding.
- **Containers.** Non-root, read-only root filesystem, no capabilities, no service account token.
- **Outbound hosts.** A NetworkPolicy cannot filter by hostname, so `mcp-osv` and `mcp-github` accept only their own upstream hosts over https in their fetch, and their NetworkPolicies (in each `deployment.yaml`) limit egress to TCP 443 plus DNS.
- **Write tools never reach the model.** The agents' allow-lists mark every `erp-write` tool and every `github` write tool workflow-only; the agent-kit client refuses them to the model and leaves them out of what it sees.

## Why `docs` is custom

The design called for the reference MCP filesystem server. That server speaks MCP over stdio only, so running it in the cluster would need a stdio-to-HTTP proxy in front of it. The custom server is about 150 lines on the official MCP SDK, serves Streamable HTTP directly, mirrors the reference server's tool names, and adds `read_pdf_text` so invoice text can pass through the gateway's prompt-injection check before a model reads it. It reads only PDFs written by the synthetic-data generator (uncompressed text); real documents would need a proper PDF parser.

## Deploying and checking

The apply scripts (`scripts/local/apply-k8s.sh`, `scripts/gke/apply-k8s.sh`) build the custom server images (and the sandbox image), create the Postgres Secrets (two for the ERP servers, two for the FinOps ones), the sandbox namespace and its proxy password, and, when `FLEET_GITHUB_REPO` and `FLEET_GITHUB_TOKEN` are set, `mcp-github`'s Secret and ConfigMap ([setup](../../agents/technology/cve-remediator/README.md#setup-the-fleet-repository)); then they deploy these servers with the rest of the platform and load the synthetic ERP and the FinOps bill once (the bill is generated on the machine running the script, from the agent's seeded generator). Without the fleet settings `mcp-github` waits in `CreateContainerConfigError` and nothing else is affected.

```bash
scripts/local/mcp-verify.sh           # tools per server, one call per server, allow-list checks; changes no data
scripts/local/mcp-verify.sh cve       # the same for osv, github and sandbox-runner (not yet run)
scripts/local/mcp-verify.sh finops    # the same for finops-read and finops-write (not yet run)
scripts/local/finops-load.sh          # reload the FinOps bill from its seeded generator
scripts/local/sandbox-verify.sh       # the sandbox's network phases, from inside Jobs (not yet run)
scripts/local/match-engine-load.sh    # HPA demo: 3 minutes of load, prints replicas as they change
scripts/local/erp-load.sh             # reset the ERP to its seeded state
```

## Adding a server

Add a folder with a Deployment, Service and ServiceAccount, labelled `app.kubernetes.io/name: mcp-<server>` and `app.kubernetes.io/component: mcp-server`, listen on 8080 at `/mcp`, list it in [`kustomization.yaml`](kustomization.yaml), and add its tools to the agent's allow-list. A custom server goes in `apps/mcp-<server>/` so `build-push.sh` can build it.
