// sandbox-runner MCP server over Streamable HTTP (stateless): diff policy and sandboxed test Jobs.
//   POST /mcp      MCP requests
//   GET  /healthz  liveness and readiness
// SANDBOX_IMAGE (required): the image both Job containers run.
// SANDBOX_NAMESPACE: where Jobs go; default sandbox. SANDBOX_RUNTIME_CLASS: gvisor on GKE, unset on k3d.
// SANDBOX_EGRESS_IP: the sandbox-egress Service's ClusterIP; when set, sandbox pods get no cluster DNS.
// SANDBOX_PROXY_SECRET: Secret (key password) with the egress proxy's password; default sandbox-egress-auth.
// SANDBOX_CPU / SANDBOX_MEMORY: per container; default 1 / 2Gi.
// SANDBOX_INSTALL_TIMEOUT_SEC / SANDBOX_TEST_TIMEOUT_SEC: default 300 / 600.
// ALLOWED_HOSTS: comma-separated Host names accepted; default any. PORT: default 8080.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { kubernetesSandboxK8s } from "./k8s.js";
import type { RunnerOptions } from "./runner.js";
import { createSandboxServer } from "./server.js";

const port = Number(process.env.PORT ?? 8080);
const allowedHosts = (process.env.ALLOWED_HOSTS ?? "").split(",").map((h) => h.trim()).filter(Boolean);

function positiveInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${name} must be a positive integer, got ${raw}`);
  return n;
}

const image = process.env.SANDBOX_IMAGE;
if (!image) {
  console.error(JSON.stringify({ level: "error", msg: "SANDBOX_IMAGE is required" }));
  process.exit(1);
}
const egressIp = process.env.SANDBOX_EGRESS_IP;
if (egressIp && !/^(\d{1,3}\.){3}\d{1,3}$|^[0-9a-fA-F:]+:[0-9a-fA-F:]*$/.test(egressIp)) {
  console.error(JSON.stringify({ level: "error", msg: "SANDBOX_EGRESS_IP must be an IP address", value: egressIp }));
  process.exit(1);
}
const proxySecret = process.env.SANDBOX_PROXY_SECRET || "sandbox-egress-auth";
if (!/^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/.test(proxySecret)) {
  console.error(JSON.stringify({ level: "error", msg: "SANDBOX_PROXY_SECRET must be a Secret name", value: proxySecret }));
  process.exit(1);
}
const runner: RunnerOptions = {
  proxySecret,
  image,
  namespace: process.env.SANDBOX_NAMESPACE || "sandbox",
  ...(process.env.SANDBOX_RUNTIME_CLASS ? { runtimeClass: process.env.SANDBOX_RUNTIME_CLASS } : {}),
  ...(egressIp ? { egressIp } : {}),
  limits: {
    cpu: process.env.SANDBOX_CPU || "1",
    memory: process.env.SANDBOX_MEMORY || "2Gi",
    installTimeoutSec: positiveInt("SANDBOX_INSTALL_TIMEOUT_SEC", 300),
    testTimeoutSec: positiveInt("SANDBOX_TEST_TIMEOUT_SEC", 600),
  },
  log: (msg, fields) => console.log(JSON.stringify({ level: "info", msg, ...fields })),
};
const k8s = kubernetesSandboxK8s();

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
  // A client that goes away (for example after its own timeout) stops this run's polling; the Job
  // keeps running, and the activity's retry attaches to it by name.
  const abort = new AbortController();
  const server = createSandboxServer({ k8s, runner, signal: abort.signal });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on("close", () => {
    if (!res.writableFinished) abort.abort();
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
// run_tests holds a request open for up to the sandbox deadline (about 17 minutes by default).
http.requestTimeout = 0;
http.listen(port, () => console.log(JSON.stringify({ level: "info", msg: "sandbox-runner MCP server listening", port, namespace: runner.namespace, runtimeClass: runner.runtimeClass ?? null })));
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => http.close(() => process.exit(0)));
}
