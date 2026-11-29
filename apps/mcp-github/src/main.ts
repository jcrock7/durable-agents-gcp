// github MCP server over Streamable HTTP (stateless), pinned to one repository.
//   POST /mcp      MCP requests
//   GET  /healthz  liveness and readiness
// Needs GITHUB_REPO (owner/name) and GITHUB_TOKEN; it exits at startup without them.
// Outbound HTTPS goes only to api.github.com and codeload.github.com (enforced in the server's fetch).
// ALLOWED_HOSTS: comma-separated Host names accepted; default any. PORT: default 8080.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { parseRepo, type Repo } from "./repo.js";
import { createGithubServer } from "./server.js";

let repo: Repo;
const token = process.env.GITHUB_TOKEN?.trim() ?? "";
try {
  repo = parseRepo(process.env.GITHUB_REPO);
  if (!token) throw new Error("GITHUB_TOKEN is not set");
} catch (error) {
  console.error(JSON.stringify({ level: "error", msg: "invalid configuration", error: error instanceof Error ? error.message : "invalid" }));
  process.exit(1);
}

const port = Number(process.env.PORT ?? 8080);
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
  const server = createGithubServer({ repo, token });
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
    console.error(JSON.stringify({ level: "error", msg: "request failed", error: String(error).split(token).join("[redacted]") }));
    if (!res.headersSent) res.writeHead(500).end();
  });
});
http.listen(port, () => console.log(JSON.stringify({ level: "info", msg: "github MCP server listening", port, repo: `${repo.owner}/${repo.name}` })));
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => http.close(() => process.exit(0)));
}
