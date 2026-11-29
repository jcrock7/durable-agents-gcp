// osv MCP server over Streamable HTTP (stateless): lockfile scan, OSV advisories, fix version and release notes.
//   POST /mcp      MCP requests
//   GET  /healthz  liveness and readiness
// Outbound HTTPS goes only to api.osv.dev and registry.npmjs.org (enforced in the server's fetch).
// ALLOWED_HOSTS: comma-separated Host names accepted; default any. PORT: default 8080.
// OSV_FIXTURES_DIR: for the evals only. When set, OSV queries, advisories and packuments are read from the
// recordings in that directory instead of the network (see fixtures.ts); tarballs still come from the registry.
import { serveMcp } from "@agents/mcp-server-kit";
import { osvDepsFromEnv } from "./fixtures.js";
import { createOsvServer } from "./server.js";

const deps = osvDepsFromEnv(process.env);
serveMcp({ name: "osv", createServer: () => createOsvServer(deps), fields: deps.fetch ? { fixtures: process.env.OSV_FIXTURES_DIR } : {} });
