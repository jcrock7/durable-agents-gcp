// The HTTP side of the sandbox-runner MCP server: one stateless Streamable HTTP request at a time.
import type { Server } from "node:http";
import { createMcpHttpServer } from "@agents/mcp-server-kit";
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
  const http = createMcpHttpServer({
    // A client that goes away (for example after its own timeout) stops this run's polling; the Job
    // keeps running, and the activity's retry attaches to it by name.
    createServer: ({ signal }) => createSandboxServer({ ...deps, signal }),
    // SSE, not a JSON response: the headers go out at once, and progress notifications (every 30 s
    // during run_tests) plus the SDK's keep-alive comments keep the client's fetch from timing out
    // (undici's default headers and body timeouts are 300 s; a run takes up to about 17 minutes).
    enableJsonResponse: options.jsonResponse ?? false,
    allowedHosts: options.allowedHosts,
    log: options.log,
  });
  // run_tests holds a request open for up to the sandbox deadline (about 17 minutes by default).
  http.requestTimeout = 0;
  return http;
}
