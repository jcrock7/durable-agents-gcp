// The HTTP side of the sandbox-runner MCP server: one stateless Streamable HTTP request at a time.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createSandboxServer, type SandboxServerDeps } from "./server.js";

export interface HttpOptions {
  /** Host names accepted; empty means any. */
  allowedHosts?: string[];
  /** For tests: answer with a JSON body instead of SSE (the transport's other mode). */
  jsonResponse?: boolean;
  log?: (msg: string, fields?: Record<string, unknown>) => void;
}

/** An HTTP server for POST /mcp and GET /healthz. */
export function createSandboxHttpServer(deps: Omit<SandboxServerDeps, "signal">, options: HttpOptions = {}): Server {
  const allowedHosts = options.allowedHosts ?? [];
  const hostAllowed = (req: IncomingMessage) => allowedHosts.length === 0 || allowedHosts.includes((req.headers.host ?? "").replace(/:\d+$/, ""));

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
    const server = createSandboxServer({ ...deps, signal: abort.signal });
    // SSE, not a JSON response: the headers go out at once, and progress notifications (every 30 s
    // during run_tests) plus the SDK's keep-alive comments keep the client's fetch from timing out
    // (undici's default headers and body timeouts are 300 s; a run takes up to about 17 minutes).
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: options.jsonResponse ?? false });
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
      options.log?.("request failed", { error: String(error) });
      if (!res.headersSent) res.writeHead(500).end();
    });
  });
  // run_tests holds a request open for up to the sandbox deadline (about 17 minutes by default).
  http.requestTimeout = 0;
  return http;
}
