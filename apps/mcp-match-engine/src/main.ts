// match-engine MCP server over Streamable HTTP (stateless), scaled by a HorizontalPodAutoscaler.
//   POST /mcp      MCP requests
//   GET  /healthz  liveness and readiness
// Reads ERP data through erp-read (MCP_ERP_READ_URL, default the in-cluster Service).
// TOLERANCE_PRICE_PCT / TOLERANCE_PRICE_CENTS / TOLERANCE_QUANTITY: default tolerance (2 / 5000 / 0).
// ALLOWED_HOSTS: comma-separated Host names accepted; default any. PORT: default 8080.
import { connectHttp, McpToolbox } from "@agents/agent-kit";
import { serveMcp } from "@agents/mcp-server-kit";
import { ERP_READ_TOOLS, loadMatchInput } from "./load.js";
import { createMatchServer } from "./server.js";

const tolerance = {
  pricePct: Number(process.env.TOLERANCE_PRICE_PCT ?? 2),
  priceCents: Number(process.env.TOLERANCE_PRICE_CENTS ?? 5000),
  quantity: Number(process.env.TOLERANCE_QUANTITY ?? 0),
};

// One long-lived erp-read session per process. If it breaks, start a new one and retry once.
let toolbox = newToolbox();
function newToolbox() {
  return new McpToolbox({ policy: { allow: ERP_READ_TOOLS }, connect: (server) => connectHttp(server) });
}
async function load(invoiceId: string) {
  try {
    return await loadMatchInput(toolbox, invoiceId);
  } catch (error) {
    if (error instanceof Error && error.name === "NotFoundError") throw error;
    const broken = toolbox;
    toolbox = newToolbox();
    void broken.close();
    return loadMatchInput(toolbox, invoiceId);
  }
}
// Keep the call log from growing forever in a long-running server.
setInterval(() => toolbox.calls.splice(0, toolbox.calls.length), 60_000).unref();

serveMcp({
  name: "match-engine",
  createServer: () => createMatchServer({ load, tolerance }),
  fields: { tolerance },
  onClose: () => toolbox.close(),
});
