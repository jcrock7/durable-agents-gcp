// The pinned repository, secret redaction, the allow-listed fetch, and the tarball reader for search_code.
import { allowlistedFetch as kitFetch, readCapped as kitReadCapped, untar, type Fetch } from "@agents/mcp-server-kit";

export type { Fetch };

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

/**
 * Every branch this server writes starts with one of these, so a bug elsewhere can never write to
 * main: `cve/` for the CVE Remediator's upgrades, `finops/` for the FinOps Cost Sentinel's approved
 * change requests.
 */
export const BRANCH_PREFIXES = ["cve/", "finops/"] as const;
/** The CVE Remediator's prefix (its branch names are built from it). */
export const BRANCH_PREFIX = BRANCH_PREFIXES[0];

export function assertBranch(branch: string): void {
  const prefixed = BRANCH_PREFIXES.some((p) => branch.startsWith(p) && branch.length > p.length);
  if (!prefixed || !/^[A-Za-z0-9._/-]+$/.test(branch) || branch.includes("..") || branch.endsWith("/") || branch.endsWith(".lock") || branch.includes("//") || branch.length > 200) {
    throw new Error(`branch must be a valid name starting with ${BRANCH_PREFIXES.join(" or ")}`);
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

export interface FetchTimeouts {
  timeoutMs?: number;
  tarballTimeoutMs?: number;
}

/**
 * Wraps a fetch so it only talks to api.github.com and codeload.github.com over https. Redirects are
 * followed by hand, only for GET and only to those hosts, and the Authorization header is dropped when
 * the host changes (the tarball redirect to codeload carries its own short-lived token in the URL).
 */
export function allowlistedFetch(inner: Fetch, timeouts: FetchTimeouts = {}): Fetch {
  const { timeoutMs = API_TIMEOUT_MS, tarballTimeoutMs = TARBALL_TIMEOUT_MS } = timeouts;
  const isTarball = (url: URL) => url.hostname === "codeload.github.com" || /\/tarball(\/|$)/.test(url.pathname);
  return kitFetch(inner, { hosts: ALLOWED_FETCH_HOSTS, timeoutMs, tarballTimeoutMs, isTarball, maxRedirects: 3 });
}

/** Reads a response body, failing as soon as it passes `max` bytes. */
export const readCapped = (res: Response, max: number): Promise<Buffer> => kitReadCapped(res, max, () => `archive is larger than ${max} bytes`);

export interface TextFile {
  path: string;
  text: string;
}

export const MAX_TEXT_FILE_BYTES = 1024 * 1024;
const MAX_UNPACKED_BYTES = 256 * 1024 * 1024;
const MAX_KEPT_BYTES = 64 * 1024 * 1024;

/**
 * The text files of a gzip tar archive (as GitHub serves a commit), without the leading
 * `owner-repo-sha/` folder. Binary files (a NUL byte in the first 8 KB), files of 1 MiB or more,
 * links and anything with an odd path are left out.
 */
export function readTextFiles(tgz: Uint8Array): TextFile[] {
  const files: TextFile[] = [];
  let kept = 0;
  for (const { name, size, data } of untar(tgz, MAX_UNPACKED_BYTES)) {
    const path = name.split("/").slice(1).join("/");
    if (!path || path.split("/").some((s) => s === ".." || s === "") || size >= MAX_TEXT_FILE_BYTES) continue;
    if (data.subarray(0, 8000).includes(0)) continue;
    if (kept + size > MAX_KEPT_BYTES) throw new Error("repository text is too large to search");
    kept += size;
    files.push({ path, text: data.toString("utf8") });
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
