# Technology agents

Agents for software and IT organizations: engineering, operations, support and security work. Typical fit for the platform: workflows that span several systems (tickets, repositories, cloud consoles), changes proposed as pull requests for review, and runs that must survive failures partway through.

Agents follow the [agent layout](../README.md#layout-of-an-agent), each with a `business-case.md` first. Selection and build order: [ADR-0019](../../docs/adr/0019-pattern-agent-portfolio.md). All agents use synthetic or public data, on repositories and clusters this project owns.

| Agent | Pattern | What it does | Tools ([ADR-0020](../../docs/adr/0020-mcp-tools-and-skills.md)) | Status |
|---|---|---|---|---|
| [`cve-remediator`](cve-remediator/) | Remediation by pull request | Finds a vulnerable npm dependency, upgrades it, runs the tests in a sandbox, opens a pull request with the evidence for a person to merge | Custom `osv`, `github` (pinned to the fleet repository) and `sandbox-runner` (throwaway Jobs; gVisor on GKE) | Built (prototype, [#28](https://github.com/jcrock7/durable-agents-gcp/issues/28)). Neither k3d nor GKE has run it yet; the evals are written but not run ([results](cve-remediator/evals/RESULTS.md)) |
| [`finops-cost-sentinel`](finops-cost-sentinel/) | Analysis and explanation | Answers a question about spend: explains the change, attributes it to owners, flags idle compute and GPU spend, proposes rightsizing behind an approval gate | MCP Toolbox for Databases (`finops-read`, `finops-write`) over a synthetic FOCUS 1.0 bill; BigQuery billing export later | Built (prototype, [#29](https://github.com/jcrock7/durable-agents-gcp/issues/29)). Neither k3d nor GKE has run it yet; the evals are written but not run ([results](finops-cost-sentinel/evals/RESULTS.md)) |
| `incident-commander` | Monitor, diagnose, act | Correlates an alert with recent deploys and config changes, maps the blast radius, proposes a rollback a person approves, drafts the postmortem | Kubernetes, Prometheus and Grafana MCP servers; an open-source demo app with injected faults | Planned, last |
