// osv MCP server over Streamable HTTP (stateless): lockfile scan, OSV advisories, fix version and release notes.
//   POST /mcp      MCP requests
//   GET  /healthz  liveness and readiness
// Outbound HTTPS goes only to api.osv.dev and registry.npmjs.org (enforced in the server's fetch).
// ALLOWED_HOSTS: comma-separated Host names accepted; default any. PORT: default 8080.
// OSV_FIXTURES_DIR: for the evals only. When set, OSV queries, advisories and packuments are read from the
// recordings in that directory instead of the network (see fixtures.ts); tarballs still come from the registry.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { osvDepsFromEnv } from "./fixtures.js";
import { createOsvServer } from "./server.js";

const port = Number(process.env.PORT ?? 8080);
const deps = osvDepsFromEnv(process.env);
const allowedHosts = (process.env.ALLOWED_HOSTS ?? "").split(",").map((h) => h.trim()).filter(Boolean);

function hostAllowed(req: IncomingMessage): boolean {
  if (allowedHosts.length === 0) return true;
  return allowedHosts.includes((req.headers.host ?? "").replace(/:\d+$/, ""));
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const path = (req.url ?? "/").split("?")[0];
  if (path === "/healthz") {
    res.writeHead(200, { "content-type": "text/plain" }).end("ok");
    return;
  }
  if (path !== "/mcp") {
    res.writeHead(404).end();
    return;
  }
  if (!hostAllowed(req)) {
    res.writeHead(403).end();
    return;
  }
  if (req.method !== "POST") {
    res.writeHead(405, { allow: "POST" }).end();
    return;
  }
  const server = createOsvServer(deps);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on("close", () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res);
}

const http = createServer((req, res) => {
  handle(req, res).catch((error: unknown) => {
    console.error(JSON.stringify({ level: "error", msg: "request failed", error: String(error) }));
    if (!res.headersSent) res.writeHead(500).end();
  });
});
http.listen(port, () => console.log(JSON.stringify({ level: "info", msg: "osv MCP server listening", port, ...(deps.fetch ? { fixtures: process.env.OSV_FIXTURES_DIR } : {}) })));
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => http.close(() => process.exit(0)));
}
