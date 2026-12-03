// starter MCP server: stub tools over synthetic purchase requests, over Streamable HTTP (stateless).
//   POST /mcp      MCP requests
//   GET  /healthz  liveness and readiness
// PORT: default 8080. ALLOWED_HOSTS: comma-separated Host names accepted; default: any.
// Decisions are kept in memory and lost on restart.
import { serveMcp } from "@agents/mcp-server-kit";
import { FIRST_ID, generateItems, SEEDS } from "./data.js";
import { createStarterServer, type Decision } from "./server.js";

const store = new Map<string, Decision>();
const items = generateItems(SEEDS.tuned, 40, FIRST_ID.tuned).concat(generateItems(SEEDS.heldout, 40, FIRST_ID.heldout).slice(1));
serveMcp({ name: "starter", createServer: () => createStarterServer(store, items) });
