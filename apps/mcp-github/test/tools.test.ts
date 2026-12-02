import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { allowlistedFetch, assertBranch, createGithubServer, parseRepo } from "../dist/index.js";
import { BOT, fakeGitHub, NAME, OWNER, tarball, TOKEN, type FakeGitHub } from "./fake.js";

type Result = { content: Array<{ text: string }>; structuredContent?: Record<string, any>; isError?: boolean };
let gh: FakeGitHub;
let client: Client;
const BRANCH = "cve/svc-auth/jsonwebtoken";

async function connect(fetch: typeof globalThis.fetch, extra: Record<string, unknown> = {}) {
  const [c, s] = InMemoryTransport.createLinkedPair();
  await createGithubServer({ repo: `${OWNER}/${NAME}`, token: TOKEN, fetch, ...extra }).connect(s);
  const cl = new Client({ name: "test", version: "1" });
  await cl.connect(c);
  return cl;
}
const call = async (name: string, args: Record<string, unknown> = {}) => (await client.callTool({ name, arguments: args })) as Result;
const ok = async (name: string, args: Record<string, unknown> = {}) => {
  const r = await call(name, args);
  expect(r.isError, r.content[0]?.text).toBeFalsy();
  return r.structuredContent as Record<string, any>;
};

beforeEach(async () => {
  gh = fakeGitHub();
  client = await connect(gh.fetch);
});
afterEach(async () => client.close());

describe("github MCP server", () => {
  it("lists exactly the eleven tools; the six reads are read-only and the five writes are not", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(
      ["add_issue_comment", "create_branch", "create_issue", "create_pull_request", "find_issue", "get_file_contents", "get_main_sha", "get_pull_request", "list_commits", "push_files", "search_code"],
    );
    const readOnly = tools.filter((t) => t.annotations?.readOnlyHint).map((t) => t.name).sort();
    expect(readOnly).toEqual(["find_issue", "get_file_contents", "get_main_sha", "get_pull_request", "list_commits", "search_code"]);
    expect(tools.every((t) => !("repo" in ((t.inputSchema.properties as object) ?? {})))).toBe(true);
  });

  describe("reads", () => {
    it("get_main_sha, get_file_contents and list_commits", async () => {
      expect(await ok("get_main_sha")).toEqual({ sha: gh.baseSha });
      const f = await ok("get_file_contents", { path: "bin/run.sh", ref: "main" });
      expect(f.text).toBe("#!/bin/sh\n");
      expect(f.sha).toMatch(/^[0-9a-f]{40}$/);
      const newer = gh.advanceMain();
      const commits = await ok("list_commits", { ref: "main", limit: 5 });
      expect(commits.commits.map((c: { sha: string }) => c.sha)).toEqual([newer, gh.baseSha]);
      expect((await call("get_file_contents", { path: "nope.txt", ref: "main" })).isError).toBe(true);
    });

    it("get_pull_request by number and by head, with merged and missing cases", async () => {
      await ok("create_branch", { branch: BRANCH, sha: gh.baseSha });
      const pr = await ok("create_pull_request", { head: BRANCH, title: "t", body: "b", labels: [] });
      const byNumber = await ok("get_pull_request", { number: pr.number });
      expect(byNumber).toEqual({ number: pr.number, state: "open", url: pr.url, headSha: gh.baseSha, mergeable: null });
      gh.pulls[0]!.mergeable = true;
      expect((await ok("get_pull_request", { head: BRANCH })).mergeable).toBe(true);
      gh.pulls[0]!.state = "closed";
      gh.pulls[0]!.merged = true;
      expect((await ok("get_pull_request", { head: BRANCH })).state).toBe("merged");
      gh.pulls[0]!.merged = false;
      expect((await ok("get_pull_request", { number: pr.number })).state).toBe("closed");
      const none = await call("get_pull_request", { number: 999 });
      expect(none.content[0]!.text).toBe("null");
      expect((await call("get_pull_request", { head: "cve/other" })).content[0]!.text).toBe("null");
      expect((await call("get_pull_request", {})).isError).toBe(true);
      expect((await call("get_pull_request", { number: 1, head: BRANCH })).isError).toBe(true);
    });
  });

  describe("create_branch", () => {
    it("creates the branch at the given sha, not at main's head", async () => {
      const scanned = gh.baseSha;
      gh.advanceMain();
      expect(gh.refs["heads/main"]).not.toBe(scanned);
      expect(await ok("create_branch", { branch: BRANCH, sha: scanned })).toEqual({ created: true });
      expect(gh.refs[`heads/${BRANCH}`]).toBe(scanned);
    });

    it("is idempotent at the same sha and refuses a different one", async () => {
      const first = gh.baseSha;
      await ok("create_branch", { branch: BRANCH, sha: first });
      expect(await ok("create_branch", { branch: BRANCH, sha: first })).toEqual({ created: false });
      const other = gh.advanceMain();
      const r = await call("create_branch", { branch: BRANCH, sha: other });
      expect(r.isError).toBe(true);
      expect(gh.refs[`heads/${BRANCH}`]).toBe(first);
    });

    it("treats a 422 from a concurrent creator at the same sha as already created", async () => {
      let raced = false;
      gh.hooks.failNext = (method, path) => {
        if (method === "GET" && decodeURIComponent(path).endsWith(`/git/ref/heads/${BRANCH}`) && !raced) {
          raced = true;
          gh.refs[`heads/${BRANCH}`] = gh.baseSha; // appears after the first existence check
          return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
        }
        return undefined;
      };
      expect(await ok("create_branch", { branch: BRANCH, sha: gh.baseSha })).toEqual({ created: false });
    });

    it.each(["main", "feature/x", "cve", "cve/../main", "cve//x", "cve/x/"])("refuses the branch %s and writes nothing", async (branch) => {
      const before = { ...gh.refs };
      expect((await call("create_branch", { branch, sha: gh.baseSha })).isError).toBe(true);
      expect((await call("push_files", { branch, baseSha: gh.baseSha, message: "m", files: [{ path: "a.txt", content: "a" }] })).isError).toBe(true);
      expect((await call("create_pull_request", { head: branch, title: "t", body: "b", labels: [] })).isError).toBe(true);
      expect(gh.refs).toEqual(before);
      expect(gh.calls.filter((c) => c.method !== "GET")).toEqual([]);
    });

    it("refuses an unknown commit", async () => {
      expect((await call("create_branch", { branch: BRANCH, sha: "f".repeat(40) })).isError).toBe(true);
      expect(gh.refs[`heads/${BRANCH}`]).toBeUndefined();
    });

    describe("resetIfNoOpenPr", () => {
      /** The branch left at a pushed commit by an earlier case, with its pull request in `state`. */
      async function earlierCase(state: "open" | "merged" | "closed") {
        await ok("create_branch", { branch: BRANCH, sha: gh.baseSha });
        const pushed = (await ok("push_files", { branch: BRANCH, baseSha: gh.baseSha, message: "m", files: [{ path: "a.txt", content: "v1" }] })).commitSha as string;
        await ok("create_pull_request", { head: BRANCH, title: "t", body: "b", labels: [] });
        if (state !== "open") {
          gh.pulls[0]!.state = "closed";
          gh.pulls[0]!.merged = state === "merged";
        }
        return pushed;
      }

      it("moves a branch whose pull request was merged to the given sha", async () => {
        const pushed = await earlierCase("merged");
        const next = gh.advanceMain()!;
        expect(gh.refs[`heads/${BRANCH}`]).toBe(pushed);
        expect(await ok("create_branch", { branch: BRANCH, sha: next, resetIfNoOpenPr: true })).toEqual({ created: false, reset: true });
        expect(gh.refs[`heads/${BRANCH}`]).toBe(next);
        // A push on top of the new sha now works.
        expect((await call("push_files", { branch: BRANCH, baseSha: next, message: "m2", files: [{ path: "a.txt", content: "v2" }] })).isError).toBeFalsy();
      });

      it("refuses a branch with an open pull request, and moves nothing", async () => {
        const pushed = await earlierCase("open");
        const next = gh.advanceMain()!;
        const r = await call("create_branch", { branch: BRANCH, sha: next, resetIfNoOpenPr: true });
        expect(r.isError).toBe(true);
        expect(r.content[0]!.text).toMatch(/already exists at \S+, not \S+/);
        expect(r.content[0]!.text).toMatch(/open pull request/);
        expect(gh.refs[`heads/${BRANCH}`]).toBe(pushed);
      });

      it("without the flag, still refuses a branch at another sha", async () => {
        const pushed = await earlierCase("merged");
        const next = gh.advanceMain()!;
        expect((await call("create_branch", { branch: BRANCH, sha: next })).isError).toBe(true);
        expect(gh.refs[`heads/${BRANCH}`]).toBe(pushed);
      });

      it("refuses a branch outside cve/ and writes nothing", async () => {
        gh.refs["heads/feature/x"] = gh.baseSha;
        const next = gh.advanceMain()!;
        const before = { ...gh.refs };
        expect((await call("create_branch", { branch: "feature/x", sha: next, resetIfNoOpenPr: true })).isError).toBe(true);
        expect((await call("create_branch", { branch: "main", sha: gh.baseSha, resetIfNoOpenPr: true })).isError).toBe(true);
        expect(gh.refs).toEqual(before);
        expect(gh.calls.filter((c) => c.method !== "GET")).toEqual([]);
      });
    });
  });

  describe("push_files", () => {
    const push = (over: Record<string, unknown> = {}) =>
      call("push_files", { branch: BRANCH, baseSha: gh.baseSha, message: "fix: bump jsonwebtoken", files: [{ path: "package.json", content: '{"name":"svc","v":2}\n' }, { path: "src/new.ts", content: "export {};\n" }], ...over });

    it("makes one commit on baseSha's tree and leaves every other file alone", async () => {
      await ok("create_branch", { branch: BRANCH, sha: gh.baseSha });
      gh.advanceMain({ "README.md": "changed on main\n" }); // main moved on; the branch must not pick that up
      const mainBefore = gh.refs["heads/main"];
      const { commitSha } = (await push()).structuredContent as { commitSha: string };
      expect(gh.refs[`heads/${BRANCH}`]).toBe(commitSha);
      expect(gh.commits.get(commitSha)!.parents).toEqual([gh.baseSha]);
      expect(gh.paths(commitSha)).toEqual(["README.md", "bin/run.sh", "package.json", "src/new.ts"]);
      expect(gh.fileAt(commitSha, "package.json")!.text).toBe('{"name":"svc","v":2}\n');
      expect(gh.fileAt(commitSha, "README.md")!.text).toBe("hello\n");
      expect(gh.fileAt(commitSha, "bin/run.sh")).toEqual(gh.fileAt(gh.baseSha, "bin/run.sh"));
      expect(gh.refs["heads/main"]).toBe(mainBefore);
    });

    it("keeps an executable file executable when it is rewritten", async () => {
      await ok("create_branch", { branch: BRANCH, sha: gh.baseSha });
      const r = await push({ files: [{ path: "bin/run.sh", content: "#!/bin/sh\necho hi\n" }] });
      expect(gh.fileAt(r.structuredContent!.commitSha, "bin/run.sh")).toEqual({ text: "#!/bin/sh\necho hi\n", mode: "100755" });
    });

    it("refuses when the branch head is not baseSha, and does not move it", async () => {
      await ok("create_branch", { branch: BRANCH, sha: gh.baseSha });
      const moved = gh.advanceMain();
      gh.refs[`heads/${BRANCH}`] = moved;
      const r = await push();
      expect(r.isError).toBe(true);
      expect(gh.refs[`heads/${BRANCH}`]).toBe(moved);
    });

    it("returns the same commit when a retried call finds its own commit at the head", async () => {
      await ok("create_branch", { branch: BRANCH, sha: gh.baseSha });
      const first = (await push()).structuredContent!.commitSha;
      const commitCount = gh.commits.size;
      expect((await push()).structuredContent!.commitSha).toBe(first);
      expect(gh.commits.size).toBe(commitCount);
    });

    it("refuses an empty list, duplicate paths and paths that climb out or touch .git", async () => {
      await ok("create_branch", { branch: BRANCH, sha: gh.baseSha });
      expect((await push({ files: [] })).isError).toBe(true);
      expect((await push({ files: [{ path: "a", content: "1" }, { path: "a", content: "2" }] })).isError).toBe(true);
      for (const path of ["../x", "/abs", ".git/config", "a/../b", "a//b"]) expect((await push({ files: [{ path, content: "x" }] })).isError, path).toBe(true);
      expect(gh.refs[`heads/${BRANCH}`]).toBe(gh.baseSha);
    });

    it("returns the equivalent commit a concurrent retry already put on the branch when the ref update fails", async () => {
      await ok("create_branch", { branch: BRANCH, sha: gh.baseSha });
      const first = (await push()).structuredContent!.commitSha as string;
      // Put the branch back to baseSha, then let a "concurrent" call win just before our PATCH.
      gh.refs[`heads/${BRANCH}`] = gh.baseSha;
      gh.hooks.failNext = (method, path) => {
        if (method === "PATCH" && path.includes("/git/refs/")) {
          gh.refs[`heads/${BRANCH}`] = first;
          return new Response(JSON.stringify({ message: "Update is not a fast forward" }), { status: 422 });
        }
        return undefined;
      };
      expect((await push()).structuredContent!.commitSha).toBe(first);
    });

    it("rethrows when the ref update fails and the head is not an equivalent commit", async () => {
      await ok("create_branch", { branch: BRANCH, sha: gh.baseSha });
      const other = gh.putCommit({ tree: gh.commits.get(gh.baseSha)!.tree, parents: [gh.baseSha], message: "someone else" });
      gh.hooks.failNext = (method, path) => {
        if (method === "PATCH" && path.includes("/git/refs/")) {
          gh.refs[`heads/${BRANCH}`] = other;
          return new Response(JSON.stringify({ message: "Update is not a fast forward" }), { status: 422 });
        }
        return undefined;
      };
      expect((await push()).isError).toBe(true);
      expect(gh.refs[`heads/${BRANCH}`]).toBe(other);
    });

    it("fails clearly on a truncated tree listing and refuses to overwrite a symlink or submodule", async () => {
      await ok("create_branch", { branch: BRANCH, sha: gh.baseSha });
      gh.hooks.truncateTrees = true;
      const t = await push();
      expect(t.isError).toBe(true);
      expect(t.content[0]!.text).toMatch(/too large/);
      gh.hooks.truncateTrees = false;

      const tree = new Map(gh.treeFiles(gh.baseSha));
      tree.set("link", { mode: "120000", sha: gh.putBlob("package.json") });
      tree.set("sub", { mode: "160000", sha: gh.baseSha });
      const withLinks = gh.putCommit({ tree: gh.putTree(tree), parents: [gh.baseSha], message: "links" });
      gh.refs[`heads/${BRANCH}`] = withLinks;
      for (const path of ["link", "sub"]) {
        const r = await push({ baseSha: withLinks, files: [{ path, content: "x" }] });
        expect(r.isError, path).toBe(true);
        expect(r.content[0]!.text).toMatch(/refusing to overwrite/);
      }
      expect(gh.refs[`heads/${BRANCH}`]).toBe(withLinks);
    });

    it("refuses a branch that does not exist", async () => {
      expect((await push()).isError).toBe(true);
    });
  });

  describe("create_pull_request", () => {
    const pr = { head: BRANCH, title: "Bump jsonwebtoken", body: "details", labels: ["security", "cve-remediator"] };

    it("returns the existing open PR for the head", async () => {
      await ok("create_branch", { branch: BRANCH, sha: gh.baseSha });
      const first = await ok("create_pull_request", pr);
      const second = await ok("create_pull_request", pr);
      expect(first.existed).toBe(false);
      expect(second).toMatchObject({ number: first.number, url: first.url, existed: true });
      expect(gh.pulls).toHaveLength(1);
    });

    it("creates missing labels on first use and applies them", async () => {
      await ok("create_branch", { branch: BRANCH, sha: gh.baseSha });
      gh.labels.add("security");
      const r = await ok("create_pull_request", pr);
      expect([...gh.labels].sort()).toEqual(["cve-remediator", "security"]);
      expect(gh.issues.find((i) => i.number === r.number)!.labels).toEqual(["security", "cve-remediator"]);
      expect(gh.calls.filter((c) => c.method === "POST" && c.url.endsWith("/labels") && !c.url.includes("/issues/"))).toHaveLength(1);
    });

    it("labels the PR on a retry after the first POST /pulls response was lost", async () => {
      await ok("create_branch", { branch: BRANCH, sha: gh.baseSha });
      let dropped = false;
      gh.hooks.dropResponse = (method, path) => method === "POST" && path.endsWith("/pulls") && !dropped && (dropped = true);
      expect((await call("create_pull_request", pr)).isError).toBe(true);
      expect(gh.pulls).toHaveLength(1);
      expect(gh.issues[0]!.labels).toEqual([]);
      const retry = await ok("create_pull_request", pr);
      expect(retry).toMatchObject({ number: gh.pulls[0]!.number, existed: true });
      expect(gh.issues[0]!.labels).toEqual(["security", "cve-remediator"]);
      expect([...gh.labels].sort()).toEqual(["cve-remediator", "security"]);
    });

    it("labels the PR on a retry after the label POST failed", async () => {
      await ok("create_branch", { branch: BRANCH, sha: gh.baseSha });
      let failed = false;
      gh.hooks.failNext = (method, path) => (method === "POST" && path.endsWith("/labels") && path.includes("/issues/") && !failed && (failed = true) ? new Response("{}", { status: 500 }) : undefined);
      expect((await call("create_pull_request", pr)).isError).toBe(true);
      expect((await ok("create_pull_request", pr)).existed).toBe(true);
      expect(gh.issues[0]!.labels).toEqual(["security", "cve-remediator"]);
    });

    it("targets main and fails when the head branch is missing", async () => {
      expect((await call("create_pull_request", pr)).isError).toBe(true);
      expect(gh.pulls).toHaveLength(0);
    });

    it("returns the PR a concurrent retry opened when GitHub answers 422", async () => {
      await ok("create_branch", { branch: BRANCH, sha: gh.baseSha });
      let lists = 0;
      gh.hooks.failNext = (method, path) => {
        if (method === "GET" && path.endsWith("/pulls") && lists++ === 0) {
          // the first lookup sees nothing; the PR is opened right after
          gh.pulls.push({ number: 77, state: "open", head: BRANCH, merged: false, title: "x", body: "", mergeable: null });
          gh.issues.push({ number: 77, title: "x", body: "", labels: [], assignees: [], comments: [], pull: true });
          return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
        }
        return undefined;
      };
      expect(await ok("create_pull_request", pr)).toMatchObject({ number: 77, existed: true });
    });
  });

  describe("add_issue_comment", () => {
    it("posts once for a retried call and again for different text", async () => {
      await ok("create_branch", { branch: BRANCH, sha: gh.baseSha });
      const { number } = await ok("create_pull_request", { head: BRANCH, title: "t", body: "b", labels: [] });
      const a = await ok("add_issue_comment", { number, body: "reminder" });
      expect(a.existed).toBe(false);
      expect(await ok("add_issue_comment", { number, body: "reminder" })).toMatchObject({ id: a.id, existed: true });
      expect((await ok("add_issue_comment", { number, body: "second" })).existed).toBe(false);
      expect(gh.issues.find((i) => i.number === number)!.comments.map((c) => c.body)).toEqual(["reminder", "second"]);
      expect((await call("add_issue_comment", { number: 4040, body: "x" })).isError).toBe(true);
    });

    it("with a key, posts once however many comments follow, and once per key", async () => {
      await ok("create_branch", { branch: BRANCH, sha: gh.baseSha });
      const { number } = await ok("create_pull_request", { head: BRANCH, title: "t", body: "b", labels: [] });
      const a = await ok("add_issue_comment", { number, body: "reminder", key: "case-1:remind-3" });
      expect(a.existed).toBe(false);
      await ok("add_issue_comment", { number, body: "something else" });
      expect(await ok("add_issue_comment", { number, body: "reminder", key: "case-1:remind-3" })).toMatchObject({ id: a.id, existed: true });
      expect((await ok("add_issue_comment", { number, body: "reminder", key: "case-1:remind-7" })).existed).toBe(false);
      expect(gh.issues.find((i) => i.number === number)!.comments).toHaveLength(3);
    });
  });

  describe("create_issue", () => {
    const issue = { key: "svc-auth/jsonwebtoken", title: "Manual fix needed", body: "Needs a human.", labels: ["cve-remediator"] };

    it("finds an existing issue by its key marker and does not open a second", async () => {
      const first = await ok("create_issue", issue);
      expect(first.existed).toBe(false);
      expect(gh.issues[0]!.body).toContain("<!-- cve-remediator:svc-auth/jsonwebtoken -->");
      const again = await ok("create_issue", issue);
      expect(again).toMatchObject({ number: first.number, existed: true });
      expect(gh.issues).toHaveLength(1);
      expect((await ok("create_issue", { ...issue, key: "svc-auth/jsonwebtoken-2" })).existed).toBe(false); // a key that only starts the same is another key
      expect(gh.issues).toHaveLength(2);
    });

    it("ignores a pull request that mentions the marker", async () => {
      gh.issues.push({ number: 50, title: "pr", body: "<!-- cve-remediator:svc-auth/jsonwebtoken -->", labels: [], assignees: [], comments: [], pull: true });
      expect((await ok("create_issue", issue)).existed).toBe(false);
    });

    it("strips a leading @, leaves team handles out of the assignees and mentions them in the body", async () => {
      const r = await ok("create_issue", { ...issue, assignees: ["@fleet-org/svc-auth-owners", "@octocat"] });
      const made = gh.issues.find((i) => i.number === r.number)!;
      expect(made.assignees).toEqual(["octocat"]);
      expect(made.body).toContain("@fleet-org/svc-auth-owners");
      expect(made.body).toContain("<!-- cve-remediator:svc-auth/jsonwebtoken -->");
      expect(gh.calls.filter((c) => c.method === "POST" && c.url.endsWith("/issues"))).toHaveLength(1);
    });

    it("retries without assignees on a 422 for them and names them in the body", async () => {
      gh = fakeGitHub({ assignable: () => false });
      await client.close();
      client = await connect(gh.fetch);
      const r = await ok("create_issue", { ...issue, assignees: ["octocat"] });
      const made = gh.issues.find((i) => i.number === r.number)!;
      expect(made.assignees).toEqual([]);
      expect(made.body).toContain("@octocat");
      expect(gh.calls.filter((c) => c.method === "POST" && c.url.endsWith("/issues"))).toHaveLength(2);
    });

    it("keeps assignees GitHub accepts", async () => {
      const r = await ok("create_issue", { ...issue, key: "k2", assignees: ["octocat"] });
      expect(gh.issues.find((i) => i.number === r.number)!.assignees).toEqual(["octocat"]);
    });

    it("creates the labels it needs and fails on other errors", async () => {
      await ok("create_issue", { ...issue, labels: ["cve-remediator", "needs-human"] });
      expect([...gh.labels].sort()).toEqual(["cve-remediator", "needs-human"]);
      gh.hooks.failNext = (method, path) => (method === "POST" && path.endsWith("/issues") ? new Response(JSON.stringify({ message: "boom" }), { status: 500 }) : undefined);
      expect((await call("create_issue", { ...issue, key: "k3" })).isError).toBe(true);
    });

    it("refuses a key that could break out of the marker", async () => {
      expect((await call("create_issue", { ...issue, key: "a --> b" })).isError).toBe(true);
    });
  });

  describe("key markers count only the server's own writes", () => {
    const issue = { key: "cve-svc-auth-jsonwebtoken:escalation:run-1", title: "Needs a person", body: "Findings", labels: ["cve-remediator"] };
    const outsider = (number: number, body: string) =>
      gh.issues.push({ number, title: "planted", body, labels: [], assignees: [], comments: [], pull: false, author: "someone-else" });

    it("find_issue, exact and prefix, ignores an issue an outsider opened with the marker", async () => {
      outsider(900, `<!-- cve-remediator:${issue.key} -->`);
      outsider(901, "<!-- cve-remediator:cve-svc-auth-jsonwebtoken:escalation:run-x -->");
      expect(JSON.parse((await call("find_issue", { key: issue.key })).content[0]!.text)).toBeNull();
      expect(JSON.parse((await call("find_issue", { key: "cve-svc-auth-jsonwebtoken:escalation", prefix: true })).content[0]!.text)).toBeNull();
      // The lookup asks GitHub for the bot's issues only, and learns the bot's login once per server.
      const lists = gh.calls.filter((c) => c.method === "GET" && /\/issues\?/.test(c.url));
      expect(lists.every((c) => new URL(c.url).searchParams.get("creator") === BOT)).toBe(true);
      expect(gh.calls.filter((c) => c.url === "https://api.github.com/user")).toHaveLength(1);
    });

    it("create_issue opens its own issue despite an outsider's issue with the same marker", async () => {
      outsider(900, `<!-- cve-remediator:${issue.key} -->`);
      const made = await ok("create_issue", issue);
      expect(made.existed).toBe(false);
      expect(made.number).not.toBe(900);
      expect((await ok("create_issue", issue)).number).toBe(made.number);
    });

    it("add_issue_comment posts its own comment despite an outsider's comment with the same marker", async () => {
      const made = await ok("create_issue", { ...issue, key: "k-comments" });
      const target = gh.issues.find((i) => i.number === made.number)!;
      target.comments.push({ id: 999, body: "<!-- cve-remediator:comment:cve-x:remind:3 -->", author: "someone-else" });
      const c = await ok("add_issue_comment", { number: made.number, body: "Reminder", key: "cve-x:remind:3" });
      expect(c.existed).toBe(false);
      expect(c.id).not.toBe(999);
      expect((await ok("add_issue_comment", { number: made.number, body: "Reminder", key: "cve-x:remind:3" })).id).toBe(c.id);
    });
  });

  describe("find_issue", () => {
    const issue = { key: "cve-svc-auth-jsonwebtoken:escalation", title: "Needs a person", body: "Findings", labels: ["cve-remediator"] };
    const find = async (key: string) => {
      const r = await call("find_issue", { key });
      expect(r.isError, r.content[0]?.text).toBeFalsy();
      return JSON.parse(r.content[0]!.text) as unknown;
    };

    it("finds the issue create_issue opened for a key, with its state, and null for another key", async () => {
      expect(await find(issue.key)).toBeNull();
      const made = await ok("create_issue", issue);
      expect(await find(issue.key)).toEqual({ number: made.number, url: made.url, state: "open" });
      expect(await find(`${issue.key}-2`)).toBeNull();
      gh.issues.find((i) => i.number === made.number)!.state = "closed";
      expect(await find(issue.key)).toMatchObject({ number: made.number, state: "closed" });
    });

    it("with prefix: the newest open issue whose key is the key or starts with key + ':', else the newest of any state", async () => {
      const findP = async (key: string) => {
        const r = await call("find_issue", { key, prefix: true });
        expect(r.isError, r.content[0]?.text).toBeFalsy();
        return JSON.parse(r.content[0]!.text) as { number: number; state: string } | null;
      };
      const open = (key: string, state: "open" | "closed" = "open") =>
        ok("create_issue", { ...issue, key }).then((r) => {
          gh.issues.find((i) => i.number === r.number)!.state = state;
          return r.number as number;
        });
      expect(await findP("cve-svc-a-x:escalation")).toBeNull();
      // A key that shares the text but not the separator is another case.
      await open("cve-svc-a-xy:escalation:run-9");
      await open("cve-svc-a-x:escalationx:run-9");
      expect(await findP("cve-svc-a-x:escalation")).toBeNull();
      const closedOld = await open("cve-svc-a-x:escalation:run-1", "closed");
      expect(await findP("cve-svc-a-x:escalation")).toMatchObject({ number: closedOld, state: "closed" });
      const openOld = await open("cve-svc-a-x:escalation:run-2");
      const closedNew = await open("cve-svc-a-x:escalation:run-3", "closed");
      // Open beats a newer closed one.
      expect(await findP("cve-svc-a-x:escalation")).toMatchObject({ number: openOld, state: "open" });
      const openNew = await open("cve-svc-a-x:escalation:run-4");
      // The newest open one wins.
      expect(await findP("cve-svc-a-x:escalation")).toMatchObject({ number: openNew, state: "open" });
      gh.issues.find((i) => i.number === openNew)!.state = "closed";
      gh.issues.find((i) => i.number === openOld)!.state = "closed";
      expect(await findP("cve-svc-a-x:escalation")).toMatchObject({ number: openNew, state: "closed" });
      expect(closedNew).toBeLessThan(openNew);
      // The exact key still matches with prefix, and without prefix only the exact key does.
      const exact = await open("cve-svc-a-z:escalation");
      expect(await findP("cve-svc-a-z:escalation")).toMatchObject({ number: exact });
      expect(await find("cve-svc-a-x:escalation")).toBeNull();
    });

    it("a prefix match never reads past the marker's end", async () => {
      gh.issues.push({ number: 60, title: "x", body: "<!-- cve-remediator:cve-a:escalation --> :run-1 -->", labels: [], assignees: [], comments: [], pull: false });
      const r = await call("find_issue", { key: "cve-a:escalation", prefix: true });
      expect(JSON.parse(r.content[0]!.text)).toMatchObject({ number: 60 }); // the exact key, not a key "cve-a:escalation --> :run-1"
      gh.issues.push({ number: 61, title: "y", body: "<!-- cve-remediator:cve-b --> :escalation:run-1 -->", labels: [], assignees: [], comments: [], pull: false });
      expect(JSON.parse((await call("find_issue", { key: "cve-b:escalation", prefix: true })).content[0]!.text)).toBeNull();
    });

    it("ignores a pull request that carries the marker, and refuses a key that could break out of it", async () => {
      gh.issues.push({ number: 51, title: "pr", body: `<!-- cve-remediator:${issue.key} -->`, labels: [], assignees: [], comments: [], pull: true });
      expect(await find(issue.key)).toBeNull();
      expect((await call("find_issue", { key: "a --> b" })).isError).toBe(true);
    });
  });

  describe("search_code", () => {
    const ref = "a".repeat(40);
    const files = (extra: Record<string, string | Buffer> = {}) => ({
      "package.json": '{"name":"svc"}\n',
      "src/a.js": "const t = _.template(x);\nconst u = 1;\n",
      "src/b.js": "// _.template again\n",
      "docs/notes.md": "uses a.b (c) [d] literally\n",
      ...extra,
    });
    const serve = (name: string, f: Record<string, string | Buffer>) => {
      gh.tarballs[name] = tarball(f);
    };

    it("greps the commit's files for a literal string", async () => {
      serve(ref, files());
      const r = await ok("search_code", { ref, query: "_.template" });
      expect(r.matches).toEqual([
        { path: "src/a.js", line: 1, text: "const t = _.template(x);" },
        { path: "src/b.js", line: 1, text: "// _.template again" },
      ]);
      expect((await ok("search_code", { ref, query: "lodash.nothing" })).matches).toEqual([]);
    });

    it("treats the query as a literal, not a regex", async () => {
      serve(ref, files());
      expect((await ok("search_code", { ref, query: "a.b (c) [d]" })).matches).toHaveLength(1);
      expect((await ok("search_code", { ref, query: ".*" })).matches).toEqual([]);
      expect((await ok("search_code", { ref, query: "_.t.mplate" })).matches).toEqual([]);
    });

    it("limits to a path folder or file", async () => {
      serve(ref, files());
      expect((await ok("search_code", { ref, query: "_.template", path: "src/b.js" })).matches.map((m: { path: string }) => m.path)).toEqual(["src/b.js"]);
      expect((await ok("search_code", { ref, query: "_.template", path: "docs" })).matches).toEqual([]);
      expect((await ok("search_code", { ref, query: "_.template", path: "sr" })).matches).toEqual([]);
    });

    it("caps matches at 50", async () => {
      serve(ref, files({ "big.txt": "needle\n".repeat(80), "z.txt": "needle\n" }));
      const r = await ok("search_code", { ref, query: "needle" });
      expect(r.matches).toHaveLength(50);
      expect(r.matches[0]).toEqual({ path: "big.txt", line: 1, text: "needle" });
    });

    it("skips binary files and files of 1 MiB or more", async () => {
      serve(ref, files({ "img.bin": Buffer.concat([Buffer.from("needle"), Buffer.from([0, 1, 2])]), "huge.txt": "needle" + "x".repeat(1024 * 1024), "ok.txt": "needle" }));
      expect((await ok("search_code", { ref, query: "needle" })).matches.map((m: { path: string }) => m.path)).toEqual(["ok.txt"]);
    });

    it("cuts a very long line", async () => {
      serve(ref, files({ "long.txt": "needle" + "y".repeat(5000) }));
      expect((await ok("search_code", { ref, query: "needle" })).matches[0].text).toHaveLength(300);
    });

    it("downloads once per ref and keeps at most three refs", async () => {
      for (const r of ["r1", "r2", "r3", "r4"]) serve(r, files());
      const downloads = () => gh.calls.filter((c) => c.url.includes("/tarball/")).length;
      for (const r of ["r1", "r2", "r3"]) await ok("search_code", { ref: r, query: "_.template" });
      await ok("search_code", { ref: "r1", query: "uses" });
      await ok("search_code", { ref: "r2", query: "uses" });
      expect(downloads()).toBe(3);
      await ok("search_code", { ref: "r4", query: "uses" }); // evicts r3, the least recently used
      expect(downloads()).toBe(4);
      await ok("search_code", { ref: "r1", query: "uses" });
      await ok("search_code", { ref: "r2", query: "uses" });
      expect(downloads()).toBe(4);
      await ok("search_code", { ref: "r3", query: "uses" });
      expect(downloads()).toBe(5);
    });

    it("shares one download between concurrent searches and does not cache a failure", async () => {
      serve("r1", files());
      await Promise.all([ok("search_code", { ref: "r1", query: "a" }), ok("search_code", { ref: "r1", query: "b" })]);
      expect(gh.calls.filter((c) => c.url.includes("/tarball/"))).toHaveLength(1);
      expect((await call("search_code", { ref: "missing", query: "a" })).isError).toBe(true);
      serve("missing", files());
      expect((await ok("search_code", { ref: "missing", query: "_.template" })).matches).toHaveLength(2);
    });

    it("sends the token to the API but not to codeload, and follows only allowed redirects", async () => {
      serve(ref, files());
      await ok("search_code", { ref, query: "x" });
      const api = gh.calls.find((c) => c.url.includes("/tarball/"))!;
      const code = gh.calls.find((c) => c.url.startsWith("https://codeload.github.com/"))!;
      expect(api.headers.get("authorization")).toContain(TOKEN);
      expect(code.headers.get("authorization")).toBeNull();
    });

    it("stops a tarball past 50 MiB while streaming", async () => {
      let pulled = 0;
      const chunk = new Uint8Array(1024 * 1024);
      const big = new ReadableStream<Uint8Array>({
        pull(c) {
          pulled++;
          if (pulled > 200) c.close();
          else c.enqueue(chunk);
        },
      });
      const f: typeof fetch = async (input, init) => {
        const url = new URL(String(input instanceof Request ? input.url : input));
        return url.pathname.includes("/tarball/") ? new Response(big, { status: 200 }) : gh.fetch(input, init);
      };
      const c2 = await connect(f);
      const r = (await c2.callTool({ name: "search_code", arguments: { ref: "huge", query: "x" } })) as Result;
      expect(r.isError).toBe(true);
      expect(r.content[0]!.text).toMatch(/larger than/);
      expect(pulled).toBeLessThan(60);
      await c2.close();
    });

    it("rejects a declared size past the cap without reading the body", async () => {
      const f: typeof fetch = async (input, init) =>
        String(input).includes("/tarball/") ? new Response("x", { status: 200, headers: { "content-length": String(60 * 1024 * 1024) } }) : gh.fetch(input, init);
      const c2 = await connect(f);
      expect(((await c2.callTool({ name: "search_code", arguments: { ref: "huge", query: "x" } })) as Result).isError).toBe(true);
      await c2.close();
    });
  });

  describe("outbound fetch", () => {
    const inner = (async () => new Response("ok")) as typeof fetch;

    it("reaches only api.github.com and codeload.github.com over https", async () => {
      const f = allowlistedFetch(inner);
      await expect(f("https://api.github.com/x")).resolves.toBeInstanceOf(Response);
      await expect(f("https://codeload.github.com/x")).resolves.toBeInstanceOf(Response);
      for (const u of ["http://api.github.com/x", "https://example.com/x", "https://api.github.com.evil.io/x", "https://api.github.com:8443/x", "https://u:p@api.github.com/x", "https://github.com/x", "https://uploads.github.com/x"]) {
        await expect(f(u), u).rejects.toThrow(/not allowed/);
      }
    });

    it("follows a GET redirect to codeload, refuses one to any other host, and refuses a redirected POST", async () => {
      const hops: Record<string, string> = { "https://api.github.com/a": "https://codeload.github.com/b", "https://api.github.com/evil": "https://example.com/c" };
      const f = allowlistedFetch((async (input: string) => {
        const next = hops[String(input)];
        return next ? new Response(null, { status: 302, headers: { location: next } }) : new Response("done");
      }) as unknown as typeof fetch);
      expect(await (await f("https://api.github.com/a")).text()).toBe("done");
      await expect(f("https://api.github.com/evil")).rejects.toThrow(/not allowed: https:\/\/example\.com/);
      await expect(f("https://api.github.com/a", { method: "POST" })).rejects.toThrow(/redirect of a POST request/);
    });

    it("times out an API call and a tarball download, raced even if the fetch ignores its signal", async () => {
      const hang = (() => new Promise<Response>(() => undefined)) as unknown as typeof fetch;
      const f = allowlistedFetch(hang, { timeoutMs: 30, tarballTimeoutMs: 80 });
      const t0 = Date.now();
      await expect(f("https://api.github.com/repos/o/n/git/ref/heads/main")).rejects.toThrow(/timed out after 30 ms/);
      await expect(f("https://api.github.com/repos/o/n/tarball/abc")).rejects.toThrow(/timed out after 80 ms/);
      await expect(f("https://codeload.github.com/o/n/legacy.tar.gz/abc")).rejects.toThrow(/timed out after 80 ms/);
      expect(Date.now() - t0).toBeLessThan(2000);
    });

    it("uses 20 s and 60 s by default", async () => {
      const f = allowlistedFetch((async () => new Response("ok")) as typeof fetch);
      expect(await (await f("https://api.github.com/x")).text()).toBe("ok");
      const src = (await import("../dist/repo.js")) as { API_TIMEOUT_MS: number; TARBALL_TIMEOUT_MS: number; MAX_TARBALL_BYTES: number };
      expect([src.API_TIMEOUT_MS, src.TARBALL_TIMEOUT_MS, src.MAX_TARBALL_BYTES]).toEqual([20_000, 60_000, 50 * 1024 * 1024]);
    });
  });

  describe("the token", () => {
    const leaks = (r: Result) => JSON.stringify(r).includes(TOKEN);

    it("is never in a tool result or error, whatever the network or GitHub echoes", async () => {
      // the network layer throws with the token in the message
      const c1 = await connect((async () => {
        throw new Error(`connect failed for https://x-access-token:${TOKEN}@api.github.com/ with Authorization: token ${TOKEN}`);
      }) as unknown as typeof fetch);
      const r1 = (await c1.callTool({ name: "get_main_sha", arguments: {} })) as Result;
      expect(r1.isError).toBe(true);
      expect(leaks(r1)).toBe(false);
      expect(r1.content[0]!.text).toContain("[redacted]");
      await c1.close();

      // GitHub answers an error that quotes the token
      const c2 = await connect((async () => new Response(JSON.stringify({ message: `Bad credentials: ${TOKEN}` }), { status: 401 })) as unknown as typeof fetch);
      const r2 = (await c2.callTool({ name: "get_file_contents", arguments: { path: "a", ref: "main" } })) as Result;
      expect(r2.isError).toBe(true);
      expect(leaks(r2)).toBe(false);
      await c2.close();

      // a file in the repo contains the token
      gh = fakeGitHub({ files: { "leak.txt": `token=${TOKEN}\n` } });
      gh.tarballs.abc = tarball({ "leak.txt": `token=${TOKEN}\n` });
      const c3 = await connect(gh.fetch);
      const r3 = (await c3.callTool({ name: "get_file_contents", arguments: { path: "leak.txt", ref: "main" } })) as Result;
      expect(leaks(r3)).toBe(false);
      expect(JSON.stringify(r3.structuredContent)).not.toContain(TOKEN);
      const r4 = (await c3.callTool({ name: "search_code", arguments: { ref: "abc", query: "token=" } })) as Result;
      expect(r4.structuredContent!.matches).toHaveLength(1);
      expect(leaks(r4)).toBe(false);
      await c3.close();
    });

    it("never appears in a startup error, and a bad GITHUB_REPO or missing token exits the process", () => {
      const main = join(dirname(fileURLToPath(import.meta.url)), "../dist/main.js");
      for (const env of [{ GITHUB_REPO: "not-a-repo", GITHUB_TOKEN: TOKEN }, { GITHUB_REPO: "a/b/c", GITHUB_TOKEN: TOKEN }, { GITHUB_REPO: "", GITHUB_TOKEN: TOKEN }, { GITHUB_REPO: "fleet-org/fleet" }]) {
        const r = spawnSync(process.execPath, [main], { env: { PATH: process.env.PATH, ...env }, encoding: "utf8", timeout: 20_000 });
        expect(r.status, JSON.stringify(env)).toBe(1);
        expect(r.stdout + r.stderr).toContain("invalid configuration");
        expect(r.stdout + r.stderr).not.toContain(TOKEN);
      }
    });
  });

  describe("repo pinning", () => {
    it("accepts owner/name only", () => {
      expect(parseRepo("fleet-org/fleet")).toEqual({ owner: "fleet-org", name: "fleet" });
      for (const bad of [undefined, "", "fleet", "a/b/c", "/b", "a/", "a b/c", "a/b c", "-a/b", "a/..", "https://github.com/a/b", "a/b.git"]) expect(() => parseRepo(bad), String(bad)).toThrow(/owner\/name/);
    });

    it("sends every request to the pinned repository and to no other", async () => {
      await ok("get_main_sha");
      await ok("get_file_contents", { path: "package.json", ref: "main" });
      await ok("create_branch", { branch: BRANCH, sha: gh.baseSha });
      await ok("find_issue", { key: "k" }); // also asks GET /user for the token's own login
      for (const c of gh.calls) expect(c.url.startsWith(`https://api.github.com/repos/${OWNER}/${NAME}/`) || c.url === "https://api.github.com/user", c.url).toBe(true);
    });

    it("assertBranch accepts cve/ names only", () => {
      expect(() => assertBranch("cve/svc-auth/@scope-pkg")).toThrow(); // the mapping drops @, so it is not valid here
      expect(() => assertBranch(BRANCH)).not.toThrow();
      expect(() => assertBranch("main")).toThrow(/cve\//);
    });

    it("assertBranch also accepts the FinOps Cost Sentinel's finops/ change branches, and nothing else", () => {
      expect(() => assertBranch("finops/cost-12")).not.toThrow();
      for (const b of ["finops", "finops/", "finops/../main", "finops//x", "finopsx/y", "main"]) expect(() => assertBranch(b), b).toThrow(/finops\//);
    });
  });
});
