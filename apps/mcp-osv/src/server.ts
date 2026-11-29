import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import semver from "semver";
import { z } from "zod";
import { parseLockfile } from "./lockfile.js";
import { getVuln, queryPackage, toAdvisory, type Advisory, type Fetch, type Hit } from "./osv.js";
import { getReleaseNotes } from "./release-notes.js";
import { chooseFix, getPackument } from "./versions.js";

export const ALLOWED_FETCH_HOSTS: readonly string[] = ["api.osv.dev", "registry.npmjs.org"];

/** Wraps a fetch so it only talks to api.osv.dev and registry.npmjs.org over https, and never follows a redirect. */
export interface FetchTimeouts {
  /** Per request, for advisory and packument calls. Default 20 s. */
  timeoutMs?: number;
  /** Per request, for tarball (.tgz) downloads. Default 60 s. */
  tarballTimeoutMs?: number;
}

export function allowlistedFetch(inner: Fetch, timeouts: FetchTimeouts = {}): Fetch {
  const { timeoutMs = 20_000, tarballTimeoutMs = 60_000 } = timeouts;
  return ((input: string | URL | Request, init?: RequestInit) => {
    let url: URL;
    try {
      url = new URL(input instanceof Request ? input.url : String(input));
    } catch {
      return Promise.reject(new Error("invalid URL"));
    }
    if (url.protocol !== "https:" || url.username || url.password || url.port || !ALLOWED_FETCH_HOSTS.includes(url.hostname)) {
      return Promise.reject(new Error(`request not allowed: ${url.protocol}//${url.host} (only ${ALLOWED_FETCH_HOSTS.join(" and ")} over https)`));
    }
    const ms = url.pathname.endsWith(".tgz") ? tarballTimeoutMs : timeoutMs;
    const timeout = AbortSignal.timeout(ms);
    const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
    // The signal also aborts a real fetch mid-body; the race covers a fetch that ignores it.
    const expired = new Promise<never>((_, reject) => {
      const fail = () => reject(new Error(`request to ${url.host}${url.pathname} timed out after ${ms} ms`));
      if (signal.aborted) fail();
      else signal.addEventListener("abort", fail, { once: true });
    });
    const request = inner(input, { ...init, redirect: "error", signal });
    request.catch(() => undefined);
    expired.catch(() => undefined);
    return Promise.race([request, expired]);
  }) as Fetch;
}

export interface OsvServerDeps extends FetchTimeouts {
  /** The fetch used for every outbound call; wrapped so only the two allowed hosts are reachable. Default: global fetch. */
  fetch?: Fetch;
}

const json = (value: object) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }], structuredContent: value as Record<string, unknown> });
const fail = (message: string) => ({ content: [{ type: "text" as const, text: message }], isError: true });

const packageName = z
  .string()
  .max(214)
  .regex(/^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/, "not a valid npm package name")
  .describe("npm package name, for example lodash or @scope/name");
const version = z.string().refine((v) => semver.valid(v) !== null, "must be a semantic version like 1.2.3");
const advisoryId = z.string().max(100).regex(/^[A-Za-z0-9._-]+$/, "not a valid advisory id");

/** Runs `fn` over `items` with at most `limit` in flight; results keep the input order. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]!);
      }
    }),
  );
  return out;
}

/** One instance per request (stateless Streamable HTTP). */
export function createOsvServer(deps: OsvServerDeps = {}): McpServer {
  const fetch = allowlistedFetch(deps.fetch ?? globalThis.fetch, deps);
  const server = new McpServer({ name: "osv", version: "0.1.0" });
  const readOnly = { readOnlyHint: true, idempotentHint: true };
  const guarded = async (fn: () => Promise<ReturnType<typeof json>>) => {
    try {
      return await fn();
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }
  };

  server.registerTool(
    "scan_lockfile",
    {
      description:
        "Scan the text of a pnpm-lock.yaml (lockfile v9) against OSV. Returns direct: vulnerable direct dependencies (dependencies and devDependencies); transitiveOnly: vulnerable packages that are reachable only through other packages, each with its dependency path; skipped: entries that are not registry semver versions (workspace, link, git, tarball). Each hit lists its advisories with severity and the versions that fix them.",
      inputSchema: { lockfile: z.string().min(1).max(5_000_000).describe("The full text of pnpm-lock.yaml") },
      annotations: readOnly,
    },
    async ({ lockfile }) =>
      guarded(async () => {
        const parsed = parseLockfile(lockfile);
        const directKeys = new Set(parsed.direct.map((d) => `${d.name}@${d.version}`));
        const results = await mapLimit(parsed.all, 8, async (pkg) => {
          const vulns = await queryPackage(fetch, pkg.name, pkg.version);
          const advisories: Advisory[] = vulns.map((v) => toAdvisory(v, pkg.name)).sort((a, b) => a.id.localeCompare(b.id));
          return { pkg, hit: { package: pkg.name, version: pkg.version, advisories } satisfies Hit };
        });
        const vulnerable = results.filter((r) => r.hit.advisories.length > 0).sort((a, b) => a.hit.package.localeCompare(b.hit.package));
        return json({
          direct: vulnerable.filter((r) => directKeys.has(`${r.pkg.name}@${r.pkg.version}`)).map((r) => r.hit),
          transitiveOnly: vulnerable.filter((r) => !directKeys.has(`${r.pkg.name}@${r.pkg.version}`)).map((r) => ({ ...r.hit, path: r.pkg.path })),
          skipped: parsed.skipped,
        });
      }),
  );

  server.registerTool(
    "get_vulnerability",
    {
      description: "One advisory from OSV by id (GHSA-..., CVE-...): severity, aliases, the versions that fix it, the full details text and reference URLs.",
      inputSchema: { id: advisoryId.describe("Advisory id, for example GHSA-c2qf-rxjj-qqgw") },
      annotations: readOnly,
    },
    async ({ id }) =>
      guarded(async () => {
        const v = await getVuln(fetch, id);
        return json({ ...toAdvisory(v), details: v.details ?? "", references: (v.references ?? []).map((r) => r.url) });
      }),
  );

  server.registerTool(
    "choose_fix_version",
    {
      description:
        "The smallest stable, non-deprecated version above `current` that none of the listed advisories affects. It stays in the current major version when it can; otherwise it returns the smallest fixing version with majorBump true. Returns version null with a reason when no release fixes it.",
      inputSchema: { package: packageName, current: version.describe("The version in the lockfile"), advisories: z.array(advisoryId).max(50).describe("Advisory ids to fix") },
      annotations: readOnly,
    },
    async (args) =>
      guarded(async () => {
        const [packument, vulns] = await Promise.all([getPackument(fetch, args.package), Promise.all(args.advisories.map((id) => getVuln(fetch, id)))]);
        return json({ ...chooseFix({ ...packument, name: args.package }, args.current, vulns) });
      }),
  );

  server.registerTool(
    "get_release_notes",
    {
      description:
        "Release notes for upgrading a package: the CHANGELOG.md (else README.md) from the `to` version's tarball, cut to the sections after `from` up to `to` when its headings allow. At most 20,000 characters; source is none when the package ships neither file.",
      inputSchema: { package: packageName, from: version, to: version },
      annotations: readOnly,
    },
    async (args) => guarded(async () => json({ ...(await getReleaseNotes(fetch, args)) })),
  );

  return server;
}
