// The pinned repository, secret redaction, the allow-listed fetch, and the tarball reader for search_code.
import { gunzipSync } from "node:zlib";

export type Fetch = typeof globalThis.fetch;

export interface Repo {
  owner: string;
  name: string;
}

/** `owner/name`, or an error. The server refuses to start without a valid one. */
export function parseRepo(value: string | undefined): Repo {
  const m = /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100})$/.exec(value ?? "");
  if (!m || m[2] === "." || m[2] === ".." || m[2]!.endsWith(".git")) throw new Error("GITHUB_REPO must be owner/name, for example my-org/fleet");
  return { owner: m[1]!, name: m[2]! };
}

/** Every branch this server writes starts with `cve/`, so a bug elsewhere can never write to main. */
export const BRANCH_PREFIX = "cve/";

export function assertBranch(branch: string): void {
  if (!branch.startsWith(BRANCH_PREFIX) || !/^[A-Za-z0-9._/-]+$/.test(branch) || branch.includes("..") || branch.endsWith("/") || branch.endsWith(".lock") || branch.includes("//") || branch.length > 200) {
    throw new Error(`branch must be a valid name starting with ${BRANCH_PREFIX}`);
  }
}

/** Removes the token (and its URL-encoded and Basic-auth forms) from any text. */
export function createRedactor(token: string): (text: string) => string {
  const secrets = [...new Set([token, encodeURIComponent(token), Buffer.from(token).toString("base64"), Buffer.from(`x-access-token:${token}`).toString("base64")])].filter((s) => s.length >= 4);
  return (text) => secrets.reduce((out, s) => out.split(s).join("[redacted]"), text);
}

export const ALLOWED_FETCH_HOSTS: readonly string[] = ["api.github.com", "codeload.github.com"];
export const API_TIMEOUT_MS = 20_000;
export const TARBALL_TIMEOUT_MS = 60_000;
export const MAX_TARBALL_BYTES = 50 * 1024 * 1024;
const MAX_REDIRECTS = 3;

export interface FetchTimeouts {
  timeoutMs?: number;
  tarballTimeoutMs?: number;
}

const isTarball = (url: URL) => url.hostname === "codeload.github.com" || /\/tarball(\/|$)/.test(url.pathname);

function checkUrl(url: URL): void {
  if (url.protocol !== "https:" || url.username || url.password || url.port || !ALLOWED_FETCH_HOSTS.includes(url.hostname)) {
    throw new Error(`request not allowed: ${url.protocol}//${url.host} (only ${ALLOWED_FETCH_HOSTS.join(" and ")} over https)`);
  }
}

/**
 * Wraps a fetch so it only talks to api.github.com and codeload.github.com over https. Redirects are
 * followed by hand, only for GET and only to those hosts, and the Authorization header is dropped when
 * the host changes (the tarball redirect to codeload carries its own short-lived token in the URL).
 */
export function allowlistedFetch(inner: Fetch, timeouts: FetchTimeouts = {}): Fetch {
  const { timeoutMs = API_TIMEOUT_MS, tarballTimeoutMs = TARBALL_TIMEOUT_MS } = timeouts;
  return ((input: string | URL | Request, init?: RequestInit) => {
    let url: URL;
    try {
      url = new URL(input instanceof Request ? input.url : String(input));
      checkUrl(url);
    } catch (error) {
      return Promise.reject(error instanceof TypeError ? new Error("invalid URL") : error);
    }
    const ms = isTarball(url) ? tarballTimeoutMs : timeoutMs;
    const timeout = AbortSignal.timeout(ms);
    const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
    // The signal also aborts a real fetch mid-body; the race covers a fetch that ignores it.
    const expired = new Promise<never>((_, reject) => {
      const fail = () => reject(new Error(`request to ${url.host}${url.pathname} timed out after ${ms} ms`));
      if (signal.aborted) fail();
      else signal.addEventListener("abort", fail, { once: true });
    });
    const run = async (): Promise<Response> => {
      let current = url;
      let headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      for (let hop = 0; ; hop++) {
        const res = await inner(current.href, { ...init, headers, redirect: "manual", signal });
        const location = res.headers.get("location");
        if (![301, 302, 303, 307, 308].includes(res.status) || !location) return res;
        const method = (init?.method ?? "GET").toUpperCase();
        if (method !== "GET" && method !== "HEAD") throw new Error(`refusing to follow a ${res.status} redirect of a ${method} request`);
        if (hop >= MAX_REDIRECTS) throw new Error("too many redirects");
        await res.body?.cancel().catch(() => undefined);
        const next = new URL(location, current);
        checkUrl(next);
        if (next.host !== current.host) {
          headers = new Headers(headers);
          headers.delete("authorization");
        }
        current = next;
      }
    };
    const request = run();
    request.catch(() => undefined);
    expired.catch(() => undefined);
    return Promise.race([request, expired]);
  }) as Fetch;
}

/** Reads a response body, failing as soon as it passes `max` bytes. */
export async function readCapped(res: Response, max: number): Promise<Buffer> {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) {
    await res.body?.cancel().catch(() => undefined);
    throw new Error(`archive is larger than ${max} bytes`);
  }
  if (!res.body) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      throw new Error(`archive is larger than ${max} bytes`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

export interface TextFile {
  path: string;
  text: string;
}

export const MAX_TEXT_FILE_BYTES = 1024 * 1024;
const MAX_UNPACKED_BYTES = 256 * 1024 * 1024;
const MAX_KEPT_BYTES = 64 * 1024 * 1024;

const cstring = (b: Buffer): string => {
  const end = b.indexOf(0);
  return b.toString("utf8", 0, end < 0 ? b.length : end);
};

function paxPath(data: Buffer): string | undefined {
  let rest = data.toString("utf8");
  while (rest) {
    const space = rest.indexOf(" ");
    const len = Number(rest.slice(0, space));
    if (!Number.isInteger(len) || len <= 0) return undefined;
    const record = rest.slice(space + 1, len - 1);
    if (record.startsWith("path=")) return record.slice(5);
    rest = rest.slice(len);
  }
  return undefined;
}

/**
 * The text files of a gzip tar archive (as GitHub serves a commit), without the leading
 * `owner-repo-sha/` folder. Binary files (a NUL byte in the first 8 KB), files of 1 MiB or more,
 * links and anything with an odd path are left out.
 */
export function readTextFiles(tgz: Uint8Array): TextFile[] {
  const tar = gunzipSync(tgz, { maxOutputLength: MAX_UNPACKED_BYTES });
  const files: TextFile[] = [];
  let kept = 0;
  let longName: string | undefined;
  for (let offset = 0; offset + 512 <= tar.length; ) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break;
    const size = parseInt(cstring(header.subarray(124, 136)).trim() || "0", 8);
    const type = String.fromCharCode(header[156] ?? 0x30);
    if (!Number.isFinite(size) || size < 0) throw new Error("corrupt tar header");
    const data = tar.subarray(offset + 512, offset + 512 + size);
    offset += 512 + Math.ceil(size / 512) * 512;
    if (type === "L") longName = cstring(data);
    else if (type === "x") longName = paxPath(data) ?? longName;
    else if (type === "0" || type === "\0") {
      const prefix = cstring(header.subarray(257, 262)) === "ustar" ? cstring(header.subarray(345, 500)) : "";
      const full = longName ?? (prefix ? `${prefix}/${cstring(header.subarray(0, 100))}` : cstring(header.subarray(0, 100)));
      longName = undefined;
      const path = full.split("/").slice(1).join("/");
      if (!path || path.split("/").some((s) => s === ".." || s === "") || size >= MAX_TEXT_FILE_BYTES) continue;
      if (data.subarray(0, 8000).includes(0)) continue;
      if (kept + size > MAX_KEPT_BYTES) throw new Error("repository text is too large to search");
      kept += size;
      files.push({ path, text: data.toString("utf8") });
    }
  }
  return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** A small least-recently-used cache of promises, so concurrent calls for one key share one download. */
export class LruCache<V> {
  private readonly map = new Map<string, Promise<V>>();
  constructor(private readonly max: number) {}
  get(key: string, load: () => Promise<V>): Promise<V> {
    const hit = this.map.get(key);
    if (hit) {
      this.map.delete(key);
      this.map.set(key, hit);
      return hit;
    }
    const p = load();
    this.map.set(key, p);
    p.catch(() => {
      if (this.map.get(key) === p) this.map.delete(key);
    });
    while (this.map.size > this.max) this.map.delete(this.map.keys().next().value as string);
    return p;
  }
}
