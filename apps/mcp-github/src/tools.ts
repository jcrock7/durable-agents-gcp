// The GitHub operations behind the MCP tools, pinned to one repository. Writes are idempotent.
import { Octokit } from "@octokit/rest";
import { assertBranch, LruCache, MAX_TARBALL_BYTES, readCapped, readTextFiles, type Fetch, type Repo, type TextFile } from "./repo.js";

export const MAX_MATCHES = 50;
export const MAX_LINE_CHARS = 300;
export const BASE_BRANCH = "main";
const MAX_SEARCHED_REFS = 3;
const MAX_ISSUE_PAGES = 10;

export interface PullRequest {
  number: number;
  state: "open" | "closed" | "merged";
  url: string;
  headSha: string;
  mergeable: boolean | null;
}

export interface GithubTools {
  getFileContents(a: { path: string; ref: string }): Promise<{ text: string; sha: string }>;
  searchCode(a: { ref: string; query: string; path?: string }): Promise<{ matches: Array<{ path: string; line: number; text: string }> }>;
  listCommits(a: { ref: string; path?: string; limit?: number }): Promise<{ commits: Array<{ sha: string; message: string; author: string; date: string }> }>;
  getPullRequest(a: { number?: number; head?: string }): Promise<PullRequest | null>;
  getMainSha(): Promise<{ sha: string }>;
  createBranch(a: { branch: string; sha: string }): Promise<{ created: boolean }>;
  pushFiles(a: { branch: string; baseSha: string; message: string; files: Array<{ path: string; content: string }> }): Promise<{ commitSha: string }>;
  createPullRequest(a: { head: string; title: string; body: string; labels: string[] }): Promise<{ number: number; url: string; existed: boolean }>;
  addIssueComment(a: { number: number; body: string }): Promise<{ id: number; url: string; existed: boolean }>;
  createIssue(a: { key: string; title: string; body: string; labels: string[]; assignees?: string[] }): Promise<{ number: number; url: string; existed: boolean }>;
}

const statusOf = (error: unknown): number | undefined => (error as { status?: number } | null)?.status;
const messageOf = (error: unknown): string => {
  const e = error as { message?: string; response?: { data?: unknown } } | null;
  return `${e?.message ?? ""} ${JSON.stringify(e?.response?.data ?? "")}`;
};
const encodePath = (p: string) => p.split("/").map(encodeURIComponent).join("/");
export const issueMarker = (key: string) => `<!-- cve-remediator:${key} -->`;

export function createGithubTools(deps: { repo: Repo; token: string; fetch: Fetch }): GithubTools {
  const { owner, name } = deps.repo;
  const octokit = new Octokit({ auth: deps.token, request: { fetch: deps.fetch } });
  const r = { owner, repo: name };
  const tarballs = new LruCache<TextFile[]>(MAX_SEARCHED_REFS);

  const getRefSha = async (branch: string): Promise<string | undefined> => {
    try {
      const { data } = await octokit.request("GET /repos/{owner}/{repo}/git/ref/{ref}", { ...r, ref: `heads/${branch}` });
      return data.object.sha;
    } catch (error) {
      if (statusOf(error) === 404) return undefined;
      throw error;
    }
  };

  /** Creates each label that does not exist yet. */
  const ensureLabels = async (labels: string[]): Promise<void> => {
    for (const label of new Set(labels)) {
      try {
        await octokit.request("GET /repos/{owner}/{repo}/labels/{name}", { ...r, name: label });
      } catch (error) {
        if (statusOf(error) !== 404) throw error;
        try {
          await octokit.request("POST /repos/{owner}/{repo}/labels", { ...r, name: label });
        } catch (e) {
          if (statusOf(e) !== 422) throw e; // 422: another call created it first
        }
      }
    }
  };

  const toPull = (p: { number: number; state: string; html_url: string; merged_at?: string | null; merged?: boolean; head: { sha: string }; mergeable?: boolean | null }): PullRequest => ({
    number: p.number,
    state: p.merged || p.merged_at ? "merged" : p.state === "open" ? "open" : "closed",
    url: p.html_url,
    headSha: p.head.sha,
    mergeable: p.mergeable ?? null,
  });

  const findOpenPull = async (head: string) => {
    const { data } = await octokit.request("GET /repos/{owner}/{repo}/pulls", { ...r, head: `${owner}:${head}`, state: "open", per_page: 5 });
    return data.find((p) => p.head.ref === head);
  };

  return {
    async getFileContents({ path, ref }) {
      const { data } = await octokit.request("GET /repos/{owner}/{repo}/contents/{path}", { ...r, path, ref });
      if (Array.isArray(data) || data.type !== "file") throw new Error(`${path} is not a file`);
      if (data.encoding !== "base64" || typeof data.content !== "string" || (data.content === "" && data.size > 0)) throw new Error(`${path} is too large to read (${data.size} bytes)`);
      return { text: Buffer.from(data.content, "base64").toString("utf8"), sha: data.sha };
    },

    async searchCode({ ref, query, path }) {
      const files = await tarballs.get(ref, async () => {
        const res = await deps.fetch(`https://api.github.com/repos/${owner}/${name}/tarball/${encodePath(ref)}`, {
          headers: { authorization: `Bearer ${deps.token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "mcp-github" },
        });
        if (!res.ok) {
          await res.body?.cancel().catch(() => undefined);
          throw new Error(`could not download ${ref}: HTTP ${res.status}`);
        }
        return readTextFiles(await readCapped(res, MAX_TARBALL_BYTES));
      });
      const prefix = path?.replace(/^\/+|\/+$/g, "");
      const matches: Array<{ path: string; line: number; text: string }> = [];
      for (const file of files) {
        if (prefix && file.path !== prefix && !file.path.startsWith(`${prefix}/`)) continue;
        const lines = file.text.split("\n");
        for (let i = 0; i < lines.length && matches.length < MAX_MATCHES; i++) {
          if (lines[i]!.includes(query)) matches.push({ path: file.path, line: i + 1, text: lines[i]!.replace(/\r$/, "").slice(0, MAX_LINE_CHARS) });
        }
        if (matches.length >= MAX_MATCHES) break;
      }
      return { matches };
    },

    async listCommits({ ref, path, limit = 20 }) {
      const { data } = await octokit.request("GET /repos/{owner}/{repo}/commits", { ...r, sha: ref, ...(path ? { path } : {}), per_page: Math.min(Math.max(limit, 1), 100) });
      return {
        commits: data.map((c) => ({ sha: c.sha, message: c.commit.message, author: c.commit.author?.name ?? "", date: c.commit.author?.date ?? "" })),
      };
    },

    async getPullRequest({ number, head }) {
      if ((number === undefined) === (head === undefined)) throw new Error("give exactly one of number or head");
      if (number !== undefined) {
        try {
          const { data } = await octokit.request("GET /repos/{owner}/{repo}/pulls/{pull_number}", { ...r, pull_number: number });
          return toPull(data);
        } catch (error) {
          if (statusOf(error) === 404) return null;
          throw error;
        }
      }
      const { data } = await octokit.request("GET /repos/{owner}/{repo}/pulls", { ...r, head: `${owner}:${head}`, state: "all", sort: "created", direction: "desc", per_page: 10 });
      const matching = data.filter((p) => p.head.ref === head);
      const chosen = matching.find((p) => p.state === "open") ?? matching[0]; // the open one, else the newest
      if (!chosen) return null;
      // The list omits mergeable; read the single PR.
      const { data: full } = await octokit.request("GET /repos/{owner}/{repo}/pulls/{pull_number}", { ...r, pull_number: chosen.number });
      return toPull(full);
    },

    async getMainSha() {
      const sha = await getRefSha(BASE_BRANCH);
      if (!sha) throw new Error(`branch ${BASE_BRANCH} not found`);
      return { sha };
    },

    async createBranch({ branch, sha }) {
      assertBranch(branch);
      const existing = await getRefSha(branch);
      if (existing !== undefined) {
        if (existing === sha) return { created: false };
        throw new Error(`branch ${branch} already exists at ${existing}, not ${sha}`);
      }
      try {
        await octokit.request("POST /repos/{owner}/{repo}/git/refs", { ...r, ref: `refs/heads/${branch}`, sha });
      } catch (error) {
        if (statusOf(error) === 422 && (await getRefSha(branch)) === sha) return { created: false }; // a concurrent retry made it
        throw error;
      }
      return { created: true };
    },

    async pushFiles({ branch, baseSha, message, files }) {
      assertBranch(branch);
      if (files.length === 0) throw new Error("no files to push");
      const seen = new Set<string>();
      for (const f of files) {
        if (seen.has(f.path)) throw new Error(`duplicate path ${f.path}`);
        seen.add(f.path);
      }
      const { data: base } = await octokit.request("GET /repos/{owner}/{repo}/git/commits/{commit_sha}", { ...r, commit_sha: baseSha });
      // Keep the mode of a file that already exists (an executable stays executable); paths not listed are untouched.
      const { data: baseTree } = await octokit.request("GET /repos/{owner}/{repo}/git/trees/{tree_sha}", { ...r, tree_sha: base.tree.sha, recursive: "1" });
      const modes = new Map(baseTree.tree.flatMap((e) => (e.type === "blob" && e.path && e.mode ? [[e.path, e.mode] as const] : [])));
      const entries: Array<{ path: string; mode: "100644" | "100755"; type: "blob"; sha: string }> = [];
      for (const f of files) {
        const { data: blob } = await octokit.request("POST /repos/{owner}/{repo}/git/blobs", { ...r, content: f.content, encoding: "utf-8" });
        entries.push({ path: f.path, mode: modes.get(f.path) === "100755" ? "100755" : "100644", type: "blob", sha: blob.sha });
      }
      const { data: tree } = await octokit.request("POST /repos/{owner}/{repo}/git/trees", { ...r, base_tree: base.tree.sha, tree: entries });

      const head = await getRefSha(branch);
      if (head === undefined) throw new Error(`branch ${branch} does not exist`);
      if (head !== baseSha) {
        // A retry after a push that succeeded: the head is our commit (same tree, parent baseSha).
        const { data: headCommit } = await octokit.request("GET /repos/{owner}/{repo}/git/commits/{commit_sha}", { ...r, commit_sha: head });
        if (headCommit.tree.sha === tree.sha && headCommit.parents.length === 1 && headCommit.parents[0]!.sha === baseSha) return { commitSha: head };
        throw new Error(`branch ${branch} is at ${head}, not baseSha ${baseSha}`);
      }
      const { data: commit } = await octokit.request("POST /repos/{owner}/{repo}/git/commits", { ...r, message, tree: tree.sha, parents: [baseSha] });
      await octokit.request("PATCH /repos/{owner}/{repo}/git/refs/{ref}", { ...r, ref: `heads/${branch}`, sha: commit.sha, force: false });
      return { commitSha: commit.sha };
    },

    async createPullRequest({ head, title, body, labels }) {
      assertBranch(head);
      const found = await findOpenPull(head);
      if (found) return { number: found.number, url: found.html_url, existed: true };
      await ensureLabels(labels);
      let created;
      try {
        ({ data: created } = await octokit.request("POST /repos/{owner}/{repo}/pulls", { ...r, head, base: BASE_BRANCH, title, body }));
      } catch (error) {
        const again = statusOf(error) === 422 ? await findOpenPull(head) : undefined; // a concurrent retry opened it
        if (again) return { number: again.number, url: again.html_url, existed: true };
        throw error;
      }
      if (labels.length > 0) await octokit.request("POST /repos/{owner}/{repo}/issues/{issue_number}/labels", { ...r, issue_number: created.number, labels });
      return { number: created.number, url: created.html_url, existed: false };
    },

    async addIssueComment({ number, body }) {
      // Idempotent against a retry: the newest comment already has this body.
      const { data: issue } = await octokit.request("GET /repos/{owner}/{repo}/issues/{issue_number}", { ...r, issue_number: number });
      if (issue.comments > 0) {
        const { data: last } = await octokit.request("GET /repos/{owner}/{repo}/issues/{issue_number}/comments", { ...r, issue_number: number, per_page: 1, page: issue.comments });
        const c = last[0];
        if (c && c.body === body) return { id: Number(c.id), url: c.html_url, existed: true };
      }
      const { data } = await octokit.request("POST /repos/{owner}/{repo}/issues/{issue_number}/comments", { ...r, issue_number: number, body });
      return { id: Number(data.id), url: data.html_url, existed: false };
    },

    async createIssue({ key, title, body, labels, assignees }) {
      const marker = issueMarker(key);
      for (let page = 1; page <= MAX_ISSUE_PAGES; page++) {
        const { data } = await octokit.request("GET /repos/{owner}/{repo}/issues", { ...r, state: "all", per_page: 100, page });
        const hit = data.find((i) => !i.pull_request && (i.body ?? "").includes(marker));
        if (hit) return { number: hit.number, url: hit.html_url, existed: true };
        if (data.length < 100) break;
      }
      await ensureLabels(labels);
      const withMarker = `${body}\n\n${marker}`;
      const create = (text: string, who?: string[]) =>
        octokit.request("POST /repos/{owner}/{repo}/issues", { ...r, title, body: text, labels, ...(who && who.length > 0 ? { assignees: who } : {}) });
      let created;
      try {
        ({ data: created } = await create(withMarker, assignees));
      } catch (error) {
        if (statusOf(error) !== 422 || !assignees || assignees.length === 0 || !/assignee/i.test(messageOf(error))) throw error;
        // Team handles from CODEOWNERS are not assignable users: open the issue without them and name the owners in the body.
        const note = `Owner (CODEOWNERS): ${assignees.map((a) => (a.startsWith("@") ? a : `@${a}`)).join(", ")}`;
        ({ data: created } = await create(`${body}\n\n${note}\n\n${marker}`));
      }
      return { number: created.number, url: created.html_url, existed: false };
    },
  };
}
