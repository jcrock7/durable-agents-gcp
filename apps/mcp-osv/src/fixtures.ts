// Fixture mode for the evals: OSV queries, advisories and packuments come from recorded files, so a new advisory
// published upstream cannot change an eval's result. Files (agents/technology/cve-remediator/evals/fixtures,
// written by its scripts/record-fixtures.mjs), with "/" in a package name as "__":
//   osv/queries.json                    { "<package>@<version>": [vulns...] }, the answers to POST /v1/query
//   osv/vuln-<id>.json                  the record for GET /v1/vulns/<id>
//   npm/<package>.json                  the packument
// A query or packument with no recording is an error, never "no advisories": a gap in the recordings must not pass
// as a clean package. An advisory with no recording is a 404, as OSV answers for an unknown id. Tarball downloads
// (release notes) go to the network: a published tarball never changes.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Fetch } from "./osv.js";
import type { OsvServerDeps } from "./server.js";

const fileName = (pkg: string) => pkg.replaceAll("/", "__");
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export function fixtureFetch(dir: string, inner: Fetch = globalThis.fetch): Fetch {
  const read = (rel: string): unknown => JSON.parse(readFileSync(join(dir, rel), "utf8"));
  let queries: Map<string, unknown[]> | undefined;
  const recordedQueries = () => (queries ??= new Map(Object.entries(existsSync(join(dir, "osv/queries.json")) ? (read("osv/queries.json") as Record<string, unknown[]>) : {})));
  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === "api.osv.dev" && url.pathname === "/v1/query") {
      const raw = input instanceof Request ? await input.clone().text() : String(init?.body ?? "");
      const { package: pkg, version } = JSON.parse(raw) as { package?: { name?: string }; version?: string };
      const vulns = pkg?.name && version ? recordedQueries().get(`${pkg.name}@${version}`) : undefined;
      if (!vulns) throw new Error(`no recorded OSV response for ${pkg?.name}@${version} (OSV_FIXTURES_DIR)`);
      return json({ vulns });
    }
    if (url.hostname === "api.osv.dev" && url.pathname.startsWith("/v1/vulns/")) {
      const id = decodeURIComponent(url.pathname.slice("/v1/vulns/".length));
      const rel = `osv/vuln-${id}.json`;
      return /^[A-Za-z0-9._-]+$/.test(id) && existsSync(join(dir, rel)) ? json(read(rel)) : json({ code: 5, message: "Bug not found." }, 404);
    }
    if (url.hostname === "registry.npmjs.org" && !url.pathname.includes("/-/")) {
      const name = decodeURIComponent(url.pathname.slice(1));
      const rel = `npm/${fileName(name)}.json`;
      if (name.includes("..") || !existsSync(join(dir, rel))) throw new Error(`no recorded packument for ${name} (OSV_FIXTURES_DIR)`);
      return json(read(rel));
    }
    return inner(input, init);
  }) as Fetch;
}

/** The server's dependencies from its environment: fixture mode when OSV_FIXTURES_DIR is set. */
export function osvDepsFromEnv(env: Record<string, string | undefined>): OsvServerDeps {
  const dir = env.OSV_FIXTURES_DIR?.trim();
  return dir ? { fetch: fixtureFetch(dir) } : {};
}
