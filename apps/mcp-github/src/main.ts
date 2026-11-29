// github MCP server over Streamable HTTP (stateless), pinned to one repository.
//   POST /mcp      MCP requests
//   GET  /healthz  liveness and readiness
// Needs GITHUB_REPO (owner/name) and GITHUB_TOKEN; it exits at startup without them.
// Outbound HTTPS goes only to api.github.com and codeload.github.com (enforced in the server's fetch).
// ALLOWED_HOSTS: comma-separated Host names accepted; default any. PORT: default 8080.
import { serveMcp } from "@agents/mcp-server-kit";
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

serveMcp({
  name: "github",
  createServer: () => createGithubServer({ repo, token }),
  redact: (text) => text.split(token).join("[redacted]"),
  fields: { repo: `${repo.owner}/${repo.name}` },
});
