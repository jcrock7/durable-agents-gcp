// The Streamable HTTP side of an MCP server, stateless: a new server and transport for every request.
//   POST /mcp      MCP requests (other methods: 405)
//   GET  /healthz  liveness and readiness
// A request whose Host is not in the allow-list gets 403 (DNS rebinding protection); an empty list allows any.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

export interface McpHttpOptions {
  /** One MCP server per request. `signal` aborts when the client goes away before the response is finished. */
  createServer: (request: { signal: AbortSignal }) => McpServer;
  /** Host names accepted; empty means any. */
  allowedHosts?: readonly string[];
  /** true (the default): answer with one JSON body. false: answer with SSE, so headers and progress go out at once. */
  enableJsonResponse?: boolean;
  /** Called with "request failed" and the error text when a request throws. Default: no log. */
  log?: (msg: string, fields: Record<string, unknown>) => void;
  /** Applied to the error text before it is logged, for example to remove a token. */
  redact?: (text: string) => string;
}

/** Comma-separated host names (the ALLOWED_HOSTS variable); empty or unset means any. */
export const parseAllowedHosts = (value: string | undefined): string[] => (value ?? "").split(",").map((h) => h.trim()).filter(Boolean);

/** An HTTP server for POST /mcp and GET /healthz. */
export function createMcpHttpServer(options: McpHttpOptions): Server {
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
      // Stateless server: no server-initiated streams or sessions to resume or delete.
      res.writeHead(405, { allow: "POST" }).end();
      return;
    }
    const abort = new AbortController();
    const server = options.createServer({ signal: abort.signal });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: options.enableJsonResponse ?? true });
    res.on("close", () => {
      if (!res.writableFinished) abort.abort();
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res);
  }

  return createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      const text = String(error);
      options.log?.("request failed", { error: options.redact ? options.redact(text) : text });
      if (!res.headersSent) res.writeHead(500).end();
    });
  });
}

export interface ListenOptions {
  /** Logged as "<name> MCP server listening". */
  name: string;
  /** Default: PORT, else 8080. */
  port?: number;
  /** Extra fields for the listening log line. */
  fields?: Record<string, unknown>;
  /** Runs after the HTTP server closes on SIGTERM or SIGINT, before the process exits. */
  onClose?: () => Promise<unknown>;
}

/** Listens, logs one JSON line, and closes then exits on SIGTERM or SIGINT. */
export function listenMcp(http: Server, options: ListenOptions): Server {
  const port = options.port ?? Number(process.env.PORT ?? 8080);
  http.listen(port, () => console.log(JSON.stringify({ level: "info", msg: `${options.name} MCP server listening`, port, ...options.fields })));
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.on(signal, () => {
      http.close(() => {
        if (options.onClose) void options.onClose().finally(() => process.exit(0));
        else process.exit(0);
      });
    });
  }
  return http;
}

export type ServeMcpOptions = McpHttpOptions & ListenOptions;

/**
 * A server's whole entry point: createMcpHttpServer, then listenMcp. Defaults: allowed hosts from
 * ALLOWED_HOSTS, and errors logged to stderr as one JSON line.
 */
export function serveMcp(options: ServeMcpOptions): Server {
  const http = createMcpHttpServer({
    ...options,
    allowedHosts: options.allowedHosts ?? parseAllowedHosts(process.env.ALLOWED_HOSTS),
    log: options.log ?? ((msg, fields) => console.error(JSON.stringify({ level: "error", msg, ...fields }))),
  });
  return listenMcp(http, options);
}
