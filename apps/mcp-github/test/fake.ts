// An in-memory fake of the GitHub REST surface mcp-github uses, served through an injected fetch.
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";

export const OWNER = "fleet-org";
export const NAME = "fleet";
export const TOKEN = "ghp_SECRETtokenVALUE0123456789abcdef";
/** The login GET /user answers for TOKEN: the author of everything the server writes. */
export const BOT = "fleet-remediator-bot";

const sha = (...parts: string[]) => createHash("sha1").update(parts.join("\0")).digest("hex");
const enc = (s: string) => new TextEncoder().encode(s);

interface Commit { tree: string; parents: string[]; message: string }
interface Entry { mode: string; sha: string }
interface Pull { number: number; state: "open" | "closed"; head: string; merged: boolean; title: string; body: string; mergeable: boolean | null }
interface Issue {
  number: number;
  title: string;
  body: string;
  labels: string[];
  assignees: string[];
  comments: Array<{ id: number; body: string; author?: string }>;
  pull: boolean;
  state?: "open" | "closed";
  /** Login of whoever opened it; BOT when absent. */
  author?: string;
}

/** A gzip tar the way GitHub serves a commit: everything under one `owner-repo-sha/` folder. */
export function tarball(files: Record<string, string | Buffer>, folder = `${OWNER}-${NAME}-abc1234`): Uint8Array {
  const blocks: Buffer[] = [];
  for (const [path, content] of Object.entries(files)) {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content);
    const header = Buffer.alloc(512);
    header.write(`${folder}/${path}`, 0, 100);
    header.write("0000644\0", 100);
    header.write(data.length.toString(8).padStart(11, "0") + "\0", 124);
    header.write("        ", 148);
    header.write("0", 156);
    header.write("ustar\0", 257);
    let sum = 0;
    for (const b of header) sum += b;
    header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
    blocks.push(header, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

export function fakeGitHub(opts: { files?: Record<string, string>; assignable?: (a: string) => boolean } = {}) {
  const blobs = new Map<string, string>();
  const trees = new Map<string, Map<string, Entry>>();
  const commits = new Map<string, Commit>();
  const refs: Record<string, string> = {};
  const labels = new Set<string>();
  const pulls: Pull[] = [];
  const issues: Issue[] = [];
  const tarballs: Record<string, Uint8Array> = {};
  const calls: Array<{ method: string; url: string; headers: Headers }> = [];
  let counter = 0;
  const hooks: { failNext?: (method: string, path: string) => Response | undefined; dropResponse?: (method: string, path: string) => boolean; truncateTrees?: boolean } = {};

  const putBlob = (text: string) => {
    const id = sha("blob", text);
    blobs.set(id, text);
    return id;
  };
  const putTree = (entries: Map<string, Entry>) => {
    const id = sha("tree", JSON.stringify([...entries].sort()));
    trees.set(id, entries);
    return id;
  };
  const putCommit = (c: Commit) => {
    const id = sha("commit", JSON.stringify(c));
    commits.set(id, c);
    return id;
  };

  const initial = new Map<string, Entry>();
  for (const [p, c] of Object.entries(opts.files ?? { "package.json": '{"name":"svc"}\n', "bin/run.sh": "#!/bin/sh\n", "README.md": "hello\n" })) {
    initial.set(p, { mode: p.endsWith(".sh") ? "100755" : "100644", sha: putBlob(c) });
  }
  const baseSha = putCommit({ tree: putTree(initial), parents: [], message: "base" });
  refs["heads/main"] = baseSha;

  /** Moves main to a new commit on top of its head, as another merge would. */
  const advanceMain = (files: Record<string, string> = { "other.txt": "x\n" }) => {
    const head = commits.get(refs["heads/main"]!)!;
    const entries = new Map(trees.get(head.tree)!);
    for (const [p, c] of Object.entries(files)) entries.set(p, { mode: "100644", sha: putBlob(c) });
    refs["heads/main"] = putCommit({ tree: putTree(entries), parents: [refs["heads/main"]!], message: `main ${++counter}` });
    return refs["heads/main"];
  };

  const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
  const notFound = () => json({ message: "Not Found" }, 404);
  const invalid = (message: string, errors: unknown[] = []) => json({ message, errors }, 422);
  const treeFiles = (commitSha: string) => trees.get(commits.get(commitSha)!.tree)!;

  const pullJson = (p: Pull) => ({
    number: p.number,
    state: p.state,
    html_url: `https://github.com/${OWNER}/${NAME}/pull/${p.number}`,
    merged: p.merged,
    merged_at: p.merged ? "2026-01-01T00:00:00Z" : null,
    mergeable: p.mergeable,
    head: { ref: p.head, sha: refs[`heads/${p.head}`] ?? "0".repeat(40) },
  });
  const issueJson = (i: Issue) => ({
    number: i.number,
    title: i.title,
    body: i.body,
    html_url: `https://github.com/${OWNER}/${NAME}/issues/${i.number}`,
    comments: i.comments.length,
    state: i.state ?? "open",
    user: { login: i.author ?? BOT },
    ...(i.pull ? { pull_request: {} } : {}),
  });

  async function handle(method: string, url: URL, headers: Headers, body: any): Promise<Response> {
    if (url.hostname === "codeload.github.com") {
      const m = /^\/[^/]+\/[^/]+\/legacy\.tar\.gz\/(.+)$/.exec(url.pathname);
      const data = m && tarballs[decodeURIComponent(m[1]!)];
      return data ? new Response(data, { status: 200 }) : notFound();
    }
    if (!/(token|bearer) /i.test(headers.get("authorization") ?? "") || !(headers.get("authorization") ?? "").includes(TOKEN)) return json({ message: "Bad credentials" }, 401);
    if (method === "GET" && url.pathname === "/user") return json({ login: BOT });
    const prefix = `/repos/${OWNER}/${NAME}`;
    if (!url.pathname.startsWith(prefix)) return notFound();
    const path = url.pathname.slice(prefix.length);
    const q = url.searchParams;
    let m: RegExpExecArray | null;

    if (method === "GET" && (m = /^\/tarball\/(.+)$/.exec(path))) {
      const ref = decodeURIComponent(m[1]!);
      return tarballs[ref] ? new Response(null, { status: 302, headers: { location: `https://codeload.github.com/${OWNER}/${NAME}/legacy.tar.gz/${m[1]}?token=short-lived` } }) : notFound();
    }
    if (method === "GET" && (m = /^\/git\/ref\/(.+)$/.exec(path))) {
      const ref = decodeURIComponent(m[1]!);
      return refs[ref] ? json({ ref: `refs/${ref}`, object: { sha: refs[ref] } }) : notFound();
    }
    if (method === "POST" && path === "/git/refs") {
      const ref = String(body.ref).replace(/^refs\//, "");
      if (refs[ref]) return invalid("Reference already exists");
      if (!commits.has(body.sha)) return invalid("Object does not exist");
      refs[ref] = body.sha;
      return json({ ref: body.ref, object: { sha: body.sha } }, 201);
    }
    if (method === "PATCH" && (m = /^\/git\/refs\/(.+)$/.exec(path))) {
      const ref = decodeURIComponent(m[1]!);
      if (!refs[ref]) return notFound();
      if (body.force === true) {
        // A forced update (create_branch's reset): any commit that exists.
        if (!commits.has(body.sha)) return invalid("Object does not exist");
        refs[ref] = body.sha;
        return json({ ref: `refs/${ref}`, object: { sha: body.sha } });
      }
      if (body.force !== false) return invalid("force must be given in this test");
      // fast-forward only
      let c = body.sha as string | undefined;
      let ok = false;
      while (c) {
        if (c === refs[ref]) ok = true;
        c = commits.get(c)?.parents[0];
      }
      if (!ok) return invalid("Update is not a fast forward");
      refs[ref] = body.sha;
      return json({ ref: `refs/${ref}`, object: { sha: body.sha } });
    }
    if (method === "GET" && (m = /^\/git\/commits\/(\w+)$/.exec(path))) {
      const c = commits.get(m[1]!);
      return c ? json({ sha: m[1], message: c.message, tree: { sha: c.tree }, parents: c.parents.map((p) => ({ sha: p })) }) : notFound();
    }
    if (method === "POST" && path === "/git/commits") {
      if (!trees.has(body.tree)) return invalid("Tree does not exist");
      const id = putCommit({ tree: body.tree, parents: body.parents, message: body.message });
      return json({ sha: id }, 201);
    }
    if (method === "GET" && (m = /^\/git\/trees\/(\w+)$/.exec(path))) {
      const t = trees.get(m[1]!);
      if (!t) return notFound();
      return json({ sha: m[1], truncated: !!hooks.truncateTrees, tree: [...t].map(([p, e]) => ({ path: p, mode: e.mode, type: "blob", sha: e.sha })) });
    }
    if (method === "POST" && path === "/git/blobs") return json({ sha: putBlob(body.content) }, 201);
    if (method === "POST" && path === "/git/trees") {
      const base = trees.get(body.base_tree);
      if (!base) return invalid("base_tree does not exist");
      const entries = new Map(base);
      for (const e of body.tree) entries.set(e.path, { mode: e.mode, sha: e.sha });
      return json({ sha: putTree(entries) }, 201);
    }
    if (method === "GET" && (m = /^\/contents\/(.+)$/.exec(path))) {
      const ref = q.get("ref") ?? "main";
      const commitSha = refs[`heads/${ref}`] ?? (commits.has(ref) ? ref : undefined);
      const entry = commitSha && treeFiles(commitSha).get(decodeURIComponent(m[1]!));
      if (!entry) return notFound();
      const text = blobs.get(entry.sha)!;
      return json({ type: "file", encoding: "base64", content: Buffer.from(text).toString("base64"), sha: entry.sha, size: text.length });
    }
    if (method === "GET" && path === "/commits") {
      const start = refs[`heads/${q.get("sha")}`] ?? q.get("sha")!;
      const out = [];
      for (let c: string | undefined = start; c && commits.has(c); c = commits.get(c)!.parents[0]) out.push({ sha: c, commit: { message: commits.get(c)!.message, author: { name: "dev", date: "2026-01-01T00:00:00Z" } } });
      return json(out.slice(0, Number(q.get("per_page") ?? 30)));
    }
    if (method === "GET" && (m = /^\/labels\/(.+)$/.exec(path))) return labels.has(decodeURIComponent(m[1]!)) ? json({ name: decodeURIComponent(m[1]!) }) : notFound();
    if (method === "POST" && path === "/labels") {
      if (labels.has(body.name)) return invalid("already_exists");
      labels.add(body.name);
      return json({ name: body.name }, 201);
    }
    if (method === "GET" && path === "/pulls") {
      const head = (q.get("head") ?? "").replace(`${OWNER}:`, "");
      const state = q.get("state") ?? "open";
      return json(pulls.filter((p) => (!head || p.head === head) && (state === "all" || p.state === state)).reverse().map(pullJson));
    }
    if (method === "GET" && (m = /^\/pulls\/(\d+)$/.exec(path))) {
      const p = pulls.find((x) => x.number === Number(m![1]));
      return p ? json(pullJson(p)) : notFound();
    }
    if (method === "POST" && path === "/pulls") {
      if (!refs[`heads/${body.head}`]) return invalid("head does not exist");
      if (pulls.some((p) => p.head === body.head && p.state === "open")) return invalid("A pull request already exists for this head");
      const number = ++counter;
      pulls.push({ number, state: "open", head: body.head, merged: false, title: body.title, body: body.body, mergeable: null });
      issues.push({ number, title: body.title, body: body.body, labels: [], assignees: [], comments: [], pull: true });
      return json(pullJson(pulls.at(-1)!), 201);
    }
    if (method === "POST" && (m = /^\/issues\/(\d+)\/labels$/.exec(path))) {
      const i = issues.find((x) => x.number === Number(m![1]));
      if (!i) return notFound();
      i.labels.push(...body.labels);
      return json(body.labels.map((name: string) => ({ name })));
    }
    if (method === "GET" && path === "/issues") {
      const page = Number(q.get("page") ?? 1);
      const per = Number(q.get("per_page") ?? 30);
      const creator = q.get("creator");
      return json([...issues].reverse().filter((i) => !creator || (i.author ?? BOT) === creator).slice((page - 1) * per, page * per).map(issueJson));
    }
    if (method === "POST" && path === "/issues") {
      const bad = (body.assignees ?? []).filter((a: string) => !(opts.assignable?.(a) ?? !/[/@]/.test(a)));
      if (bad.length > 0) return invalid("Validation Failed", [{ resource: "Issue", field: "assignees", code: "invalid", value: bad[0] }]);
      const number = ++counter;
      issues.push({ number, title: body.title, body: body.body, labels: body.labels ?? [], assignees: body.assignees ?? [], comments: [], pull: false });
      return json(issueJson(issues.at(-1)!), 201);
    }
    if (method === "GET" && (m = /^\/issues\/(\d+)$/.exec(path))) {
      const i = issues.find((x) => x.number === Number(m![1]));
      return i ? json(issueJson(i)) : notFound();
    }
    if (method === "GET" && (m = /^\/issues\/(\d+)\/comments$/.exec(path))) {
      const i = issues.find((x) => x.number === Number(m![1]));
      if (!i) return notFound();
      const page = Number(q.get("page") ?? 1);
      const per = Number(q.get("per_page") ?? 30);
      return json(i.comments.slice((page - 1) * per, page * per).map((c) => ({ id: c.id, body: c.body, html_url: `https://github.com/x/${c.id}`, user: { login: c.author ?? BOT } })));
    }
    if (method === "POST" && (m = /^\/issues\/(\d+)\/comments$/.exec(path))) {
      const i = issues.find((x) => x.number === Number(m![1]));
      if (!i) return notFound();
      const c = { id: ++counter, body: body.body as string };
      i.comments.push(c);
      return json({ id: c.id, body: c.body, html_url: `https://github.com/x/${c.id}`, user: { login: BOT } }, 201);
    }
    return json({ message: `fake: no route for ${method} ${url.pathname}` }, 501);
  }

  const fetchFn = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers);
    calls.push({ method, url: url.href, headers });
    const injected = hooks.failNext?.(method, url.pathname);
    if (injected) return injected;
    let body: unknown;
    if (typeof init?.body === "string" && init.body) body = JSON.parse(init.body);
    const res = await handle(method, url, headers, body);
    // The request took effect, but the caller never sees the answer.
    return hooks.dropResponse?.(method, url.pathname) ? new Response(JSON.stringify({ message: "Bad Gateway" }), { status: 502 }) : res;
  };

  return {
    fetch: fetchFn as typeof fetch,
    refs,
    commits,
    blobs,
    labels,
    pulls,
    issues,
    calls,
    hooks,
    baseSha,
    advanceMain,
    tarballs,
    treeFiles,
    putCommit,
    putTree,
    putBlob,
    fileAt: (commitSha: string, path: string) => {
      const e = treeFiles(commitSha).get(path);
      return e ? { text: blobs.get(e.sha)!, mode: e.mode } : undefined;
    },
    paths: (commitSha: string) => [...treeFiles(commitSha).keys()].sort(),
    enc,
  };
}
export type FakeGitHub = ReturnType<typeof fakeGitHub>;
