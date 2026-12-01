# mcp-starter (stub MCP server)

The stub tool server every scaffolded agent starts with. It serves synthetic purchase requests over Streamable HTTP (`POST /mcp`, `GET /healthz`) so a new agent has something real to call before you wire in your own systems.

| Tool | What it does |
|------|--------------|
| `get_item` | One request by id (requester, amount in cents, category, text). Never returns the eval `label`. |
| `list_items` | The ids of all requests. |
| `record_decision` | Records `approved`, `rejected` or `escalated` for a `case_id`. Idempotent: a repeat returns the first record with `repeated: true`. |

Data comes from `generateItems(seed)` in `src/data.ts`: deterministic per seed, with `ITEM-0001` identical in every seed. Two seeds (`SEEDS.tuned`, `SEEDS.heldout`) give a set to tune on and a set to check against.

Decisions are held in memory and are lost when the server restarts. Replace `src/` with your own tools when you outgrow the stub.

Deployment: `k8s/` (Service `mcp-starter`, DNS-only egress) and `Dockerfile` (build from the repo root).
