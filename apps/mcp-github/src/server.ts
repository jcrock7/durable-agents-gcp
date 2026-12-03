import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { allowlistedFetch, createRedactor, parseRepo, type Fetch, type FetchTimeouts, type Repo } from "./repo.js";
import { createGithubTools } from "./tools.js";

export interface GithubServerDeps extends FetchTimeouts {
  /** `owner/name`: the only repository this server touches. */
  repo: string | Repo;
  /** The fleet repo token. Never logged, returned or put in an error. */
  token: string;
  /** The fetch used for every outbound call; wrapped so only api.github.com and codeload.github.com are reachable. Default: global fetch. */
  fetch?: Fetch;
}

const ref = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9._/-]+$/, "not a valid branch, tag or commit")
  .refine((v) => !v.startsWith("-") && !v.includes(".."), "not a valid branch, tag or commit");
const sha = z.string().regex(/^[0-9a-f]{40}$|^[0-9a-f]{7,64}$/i, "not a commit sha");
const filePath = z
  .string()
  .min(1)
  .max(500)
  .refine((p) => !p.startsWith("/") && !p.endsWith("/") && !p.split("/").some((s) => s === "" || s === "." || s === ".." || s.toLowerCase() === ".git"), "not a valid repository path");
const label = z.string().min(1).max(50);
/** An issue key: it goes inside an HTML comment, so nothing that could close it. */
const issueKey = z.string().min(1).max(200).regex(/^[A-Za-z0-9._:@/-]+$/, "key may use letters, digits and . _ : @ / -");
const handle = z.string().regex(/^@?[A-Za-z0-9][A-Za-z0-9/_-]{0,100}$/, "not a GitHub handle");

/** One instance per request (stateless Streamable HTTP). */
export function createGithubServer(deps: GithubServerDeps): McpServer {
  const repo = typeof deps.repo === "string" ? parseRepo(deps.repo) : deps.repo;
  const redact = createRedactor(deps.token);
  const raw = deps.fetch ?? globalThis.fetch;
  // The raw fetch keys the login cache: the allow-listed wrapper is new for every request.
  const tools = createGithubTools({ repo, token: deps.token, fetch: allowlistedFetch(raw, deps), cacheKey: raw });
  const server = new McpServer({ name: "github", version: "0.1.0" });
  const readOnly = { readOnlyHint: true, idempotentHint: true };
  const write = { readOnlyHint: false, destructiveHint: false, idempotentHint: true };

  // Every result and error passes through the redactor, whatever GitHub or the network echoes back.
  const json = (value: unknown) => {
    const text = redact(JSON.stringify(value));
    const out: { content: Array<{ type: "text"; text: string }>; structuredContent?: Record<string, unknown> } = { content: [{ type: "text", text }] };
    if (value !== null && typeof value === "object") out.structuredContent = JSON.parse(text) as Record<string, unknown>;
    return out;
  };
  const guarded = async (fn: () => Promise<unknown>) => {
    try {
      return json(await fn());
    } catch (error) {
      return { content: [{ type: "text" as const, text: redact(error instanceof Error ? error.message : String(error)) }], isError: true };
    }
  };

  server.registerTool(
    "get_file_contents",
    {
      description: "The text of one file in the fleet repository at a branch, tag or commit, with its blob sha.",
      inputSchema: { path: filePath, ref: ref.describe("Branch, tag or commit sha") },
      annotations: readOnly,
    },
    async (a) => guarded(() => tools.getFileContents(a)),
  );

  server.registerTool(
    "search_code",
    {
      description:
        "Search the text files (under 1 MiB each) of the exact commit for a literal string, not a regex. Reads the commit's tarball, kept per ref. At most 50 matches, each with path, 1-based line and the line's text. `path` limits the search to a file or folder.",
      inputSchema: { ref: ref.describe("Commit sha (best), tag or branch"), query: z.string().min(1).max(200).describe("Literal text to find"), path: filePath.optional() },
      annotations: readOnly,
    },
    async (a) => guarded(() => tools.searchCode(a)),
  );

  server.registerTool(
    "list_commits",
    {
      description: "Recent commits reachable from a ref, newest first, optionally only those touching a path.",
      inputSchema: { ref, path: filePath.optional(), limit: z.number().int().min(1).max(100).optional().describe("Default 20") },
      annotations: readOnly,
    },
    async (a) => guarded(() => tools.listCommits(a)),
  );

  server.registerTool(
    "get_pull_request",
    {
      description: "One pull request by number, or the newest one for a head branch (an open one first). State is open, closed or merged; mergeable is null while GitHub computes it. Returns null when there is none.",
      inputSchema: { number: z.number().int().positive().optional(), head: ref.optional().describe("Head branch name") },
      annotations: readOnly,
    },
    async (a) => guarded(() => tools.getPullRequest(a)),
  );

  server.registerTool(
    "get_main_sha",
    { description: "The commit sha at the head of main.", inputSchema: {}, annotations: readOnly },
    async () => guarded(() => tools.getMainSha()),
  );

  server.registerTool(
    "create_branch",
    {
      description:
        "Create a branch cve/... or finops/... at the given commit (not at main's head). Returns created false when it already exists at that sha; fails when it exists elsewhere, unless resetIfNoOpenPr is true and no open pull request uses the branch: then the branch is moved to the commit (reset true). Workflow only.",
      inputSchema: { branch: z.string().min(1).max(200), sha, resetIfNoOpenPr: z.boolean().optional() },
      annotations: write,
    },
    async (a) => guarded(() => tools.createBranch(a)),
  );

  server.registerTool(
    "push_files",
    {
      description:
        "Commit the given files to a cve/... or finops/... branch as one commit on top of baseSha, which must be the branch head. Other files are untouched. A retry after success returns the same commit. Workflow only.",
      inputSchema: {
        branch: z.string().min(1).max(200),
        baseSha: sha,
        message: z.string().min(1).max(5000),
        files: z.array(z.object({ path: filePath, content: z.string().max(1_000_000) })).min(1).max(100),
      },
      annotations: write,
    },
    async (a) => guarded(() => tools.pushFiles(a)),
  );

  server.registerTool(
    "create_pull_request",
    {
      description: "Open a pull request from a cve/... or finops/... branch into main, or return the open one for that head (existed true). Labels are created if missing. Workflow only.",
      inputSchema: { head: z.string().min(1).max(200), title: z.string().min(1).max(300), body: z.string().max(65_000), labels: z.array(label).max(10) },
      annotations: write,
    },
    async (a) => guarded(() => tools.createPullRequest(a)),
  );

  server.registerTool(
    "add_issue_comment",
    {
      description: "Comment on an issue or pull request. With `key`, a hidden marker makes it idempotent: any comment on the issue with that key is returned (existed true); make the key unique per purpose, for example the case id plus the reminder day. Without `key`, it is skipped only when the newest comment has the same text. Workflow only.",
      inputSchema: {
        number: z.number().int().positive(),
        body: z.string().min(1).max(65_000),
        key: z.string().min(1).max(200).regex(/^[A-Za-z0-9._:@/-]+$/, "key may use letters, digits and . _ : @ / -").optional(),
      },
      annotations: write,
    },
    async (a) => guarded(() => tools.addIssueComment(a)),
  );

  server.registerTool(
    "find_issue",
    {
      description:
        "The issue create_issue opened for a key (found by the same hidden marker), open or closed, with its state; null when there is none. With prefix, any key equal to `key` or starting with `key:` matches, and the newest open match is returned, else the newest match of any state. Pull requests that mention the marker are ignored.",
      inputSchema: { key: issueKey, prefix: z.boolean().optional().describe("Match keys that start with `key:` too (default false)") },
      annotations: readOnly,
    },
    async (a) => guarded(() => tools.findIssue(a)),
  );

  server.registerTool(
    "create_issue",
    {
      description:
        "Open an issue, or return the one that carries the same key in its hidden marker (existed true). The match includes closed issues, so a key must be unique per case and purpose (a reopened problem needs a new key). Labels are created if missing. Assignees GitHub refuses (team handles) are dropped and named in the body. Workflow only.",
      inputSchema: {
        key: issueKey,
        title: z.string().min(1).max(300),
        body: z.string().max(65_000),
        labels: z.array(label).max(10),
        assignees: z.array(handle).max(10).optional(),
      },
      annotations: write,
    },
    async (a) => guarded(() => tools.createIssue(a)),
  );

  return server;
}
