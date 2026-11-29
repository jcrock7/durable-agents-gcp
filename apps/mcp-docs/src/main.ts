// docs MCP server: read-only access to the document store over Streamable HTTP (stateless).
//   POST /mcp      MCP requests
//   GET  /healthz  liveness and readiness
// DOCS_ROOT: the store (default /docs, built into the image). PORT: default 8080.
// ALLOWED_HOSTS: comma-separated Host names accepted (DNS rebinding protection); default: any.
import { serveMcp } from "@agents/mcp-server-kit";
import { createDocsServer } from "./server.js";

const root = process.env.DOCS_ROOT ?? "/docs";
serveMcp({ name: "docs", createServer: () => createDocsServer(root), fields: { root } });
