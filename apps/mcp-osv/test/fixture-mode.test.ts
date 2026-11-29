import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { createOsvServer, fixtureFetch, osvDepsFromEnv } from "../dist/index.js";
import { fleetLockfile } from "./fixtures.js";

const FIXTURES = fileURLToPath(new URL("../../../agents/technology/cve-remediator/evals/fixtures", import.meta.url));

type Result = { isError?: boolean; content: Array<{ text: string }>; structuredContent?: any };

/** A stand-in for the network: records every URL and answers 200 with a marker body. */
function network() {
  const calls: string[] = [];
  const fn = (async (input: string | URL | Request) => {
    calls.push(String(input instanceof Request ? input.url : input));
    return new Response("from the network", { status: 200 });
  }) as typeof fetch;
  return Object.assign(fn, { calls });
}

async function connect(deps: Parameters<typeof createOsvServer>[0]) {
  const [c, s] = InMemoryTransport.createLinkedPair();
  await createOsvServer(deps).connect(s);
  const client = new Client({ name: "t", version: "1" });
  await client.connect(c);
  return (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args }) as Promise<Result>;
}

describe("fixture mode (OSV_FIXTURES_DIR)", () => {
  it("is off without OSV_FIXTURES_DIR: the server keeps the real fetch", () => {
    expect(osvDepsFromEnv({})).toEqual({});
    expect(osvDepsFromEnv({ OSV_FIXTURES_DIR: "" })).toEqual({});
  });

  it("is on with OSV_FIXTURES_DIR", () => {
    expect(typeof osvDepsFromEnv({ OSV_FIXTURES_DIR: FIXTURES }).fetch).toBe("function");
  });

  it("scans a whole fleet lockfile from the recordings, by package and version, without calling OSV", async () => {
    const net = network();
    const call = await connect({ fetch: fixtureFetch(FIXTURES, net) });
    const r = await call("scan_lockfile", { lockfile: fleetLockfile("svc-api") });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent.direct).toEqual([]);
    const transitive = r.structuredContent.transitiveOnly.map((h: { package: string; version: string }) => `${h.package}@${h.version}`);
    expect(transitive).toContain("path-to-regexp@0.1.10");
    expect(transitive).toContain("body-parser@1.20.3");
    expect(net.calls).toEqual([]);
  });

  it("refuses a query it has no recording for, instead of reporting the package clean", async () => {
    const net = network();
    const call = await connect({ fetch: fixtureFetch(FIXTURES, net) });
    const r = await call("scan_lockfile", { lockfile: fleetLockfile("svc-catalog").replace(/semver@7\.5\.1/g, "semver@7.5.0").replace(/version: 7\.5\.1/g, "version: 7.5.0") });
    expect(r.isError).toBe(true);
    expect(r.content[0]?.text).toMatch(/no recorded OSV response for semver@7\.5\.0/);
    expect(net.calls).toEqual([]);
  });

  it("serves advisories and packuments from the recordings and answers 404 for an unrecorded advisory", async () => {
    const net = network();
    const call = await connect({ fetch: fixtureFetch(FIXTURES, net) });
    const v = await call("get_vulnerability", { id: "GHSA-c2qf-rxjj-qqgw" });
    expect(v.structuredContent).toMatchObject({ id: "GHSA-c2qf-rxjj-qqgw", fixedIn: ["5.7.2", "6.3.1", "7.5.2"] });
    const missing = await call("get_vulnerability", { id: "GHSA-0000-0000-0000" });
    expect(missing.isError).toBe(true);
    expect(missing.content[0]?.text).toMatch(/not found/);
    const fix = await call("choose_fix_version", { package: "semver", current: "7.5.1", advisories: ["GHSA-c2qf-rxjj-qqgw"] });
    expect(fix.structuredContent).toEqual({ version: "7.5.2", majorBump: false });
    expect(net.calls).toEqual([]);
  });

  it("refuses a packument it has no recording for", async () => {
    const f = fixtureFetch(FIXTURES, network());
    await expect(f("https://registry.npmjs.org/left-pad")).rejects.toThrow(/no recorded packument for left-pad/);
  });

  it("passes tarball downloads (immutable) through to the network", async () => {
    const net = network();
    const f = fixtureFetch(FIXTURES, net);
    const res = await f("https://registry.npmjs.org/semver/-/semver-7.5.2.tgz");
    expect(await res.text()).toBe("from the network");
    expect(net.calls).toEqual(["https://registry.npmjs.org/semver/-/semver-7.5.2.tgz"]);
  });

  it("maps a scoped package to its file name", async () => {
    const dir = mkdtempSync(join(tmpdir(), "osv-fixtures-"));
    mkdirSync(join(dir, "osv"));
    mkdirSync(join(dir, "npm"));
    writeFileSync(join(dir, "osv", "queries.json"), JSON.stringify({ "@scope/pkg@1.0.0": [{ id: "GHSA-x" }], "clean@1.0.0": [] }));
    writeFileSync(join(dir, "npm", "@scope__pkg.json"), JSON.stringify({ name: "@scope/pkg", versions: {} }));
    const f = fixtureFetch(dir, network());
    const q = await f("https://api.osv.dev/v1/query", { method: "POST", body: JSON.stringify({ package: { name: "@scope/pkg", ecosystem: "npm" }, version: "1.0.0" }) });
    expect(await q.json()).toEqual({ vulns: [{ id: "GHSA-x" }] });
    const p = await f("https://registry.npmjs.org/@scope%2fpkg");
    expect(await p.json()).toMatchObject({ name: "@scope/pkg" });
  });

  it("answers a recorded clean query with no advisories, but refuses an unrecorded version beside it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "osv-fixtures-"));
    mkdirSync(join(dir, "osv"));
    writeFileSync(join(dir, "osv", "queries.json"), JSON.stringify({ "clean@1.0.0": [] }));
    const f = fixtureFetch(dir, network());
    const ask = (version: string) => f("https://api.osv.dev/v1/query", { method: "POST", body: JSON.stringify({ package: { name: "clean", ecosystem: "npm" }, version }) });
    expect(await (await ask("1.0.0")).json()).toEqual({ vulns: [] });
    await expect(ask("1.0.1")).rejects.toThrow(/no recorded OSV response for clean@1\.0\.1/);
    await expect(ask("")).rejects.toThrow(/no recorded OSV response for clean@/);
  });

  it("looks queries up by recording only, whatever the package is called", async () => {
    const dir = mkdtempSync(join(tmpdir(), "osv-fixtures-"));
    mkdirSync(join(dir, "osv"));
    writeFileSync(join(dir, "osv", "queries.json"), JSON.stringify({ "__proto__@1.0.0": [{ id: "GHSA-p" }] }));
    const f = fixtureFetch(dir, network());
    const ask = (name: string) => f("https://api.osv.dev/v1/query", { method: "POST", body: JSON.stringify({ package: { name, ecosystem: "npm" }, version: "1.0.0" }) });
    expect(await (await ask("__proto__")).json()).toEqual({ vulns: [{ id: "GHSA-p" }] });
    for (const name of ["constructor", "toString", "hasOwnProperty"]) await expect(ask(name)).rejects.toThrow(new RegExp(`no recorded OSV response for ${name}@1\\.0\\.0`));
  });

  it("refuses every query when queries.json is missing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "osv-fixtures-"));
    const f = fixtureFetch(dir, network());
    await expect(f("https://api.osv.dev/v1/query", { method: "POST", body: JSON.stringify({ package: { name: "semver", ecosystem: "npm" }, version: "7.5.1" }) })).rejects.toThrow(/no recorded OSV response for semver@7\.5\.1/);
  });
});
