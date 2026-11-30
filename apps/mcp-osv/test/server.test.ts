import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { allowlistedFetch, createOsvServer } from "../dist/index.js";
import { fixtureFetch, fleetLockfile, tarball } from "./fixtures.js";

const TARBALL_URL = "https://registry.npmjs.org/semver/-/semver-7.5.2.tgz";
let client: Client;
let calls: string[];
beforeAll(async () => {
  const f = fixtureFetch({ [TARBALL_URL]: await tarball({ "package/CHANGELOG.md": "# Changelog\n\n## 7.5.2\n- fixed redos\n\n## 7.5.1\n- older\n" }) });
  calls = f.calls;
  const [c, s] = InMemoryTransport.createLinkedPair();
  await createOsvServer({ fetch: f }).connect(s);
  client = new Client({ name: "test", version: "1" });
  await client.connect(c);
});
afterAll(async () => client.close());

type Result = { content: Array<{ text: string }>; structuredContent?: Record<string, any>; isError?: boolean };
const call = async (name: string, args: Record<string, unknown>) => (await client.callTool({ name, arguments: args })) as Result;

describe("osv MCP server", () => {
  it("offers exactly the four read-only tools", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["choose_fix_version", "get_release_notes", "get_vulnerability", "scan_lockfile"]);
    expect(tools.every((t) => t.annotations?.readOnlyHint)).toBe(true);
  });

  it("scans svc-reports and lists lodash as a direct hit", async () => {
    const r = await call("scan_lockfile", { lockfile: fleetLockfile("svc-reports") });
    const lodash = r.structuredContent?.direct.find((h: { package: string }) => h.package === "lodash");
    expect(lodash).toMatchObject({ version: "4.17.20" });
    expect(lodash.advisories.map((a: { id: string }) => a.id).sort()).toEqual(["GHSA-29mw-wpgm-hmr9", "GHSA-35jh-r3h4-6jhm", "GHSA-r5fr-rjxr-66jc", "GHSA-xxjr-mmjv-4gpg"]);
    expect(r.structuredContent?.transitiveOnly).toEqual([]);
  });

  it("reports a vulnerable package that is only transitive, with its path", async () => {
    const r = await call("scan_lockfile", { lockfile: fleetLockfile("svc-api") });
    expect(r.structuredContent?.direct).toEqual([]);
    const hit = r.structuredContent?.transitiveOnly.find((h: { package: string }) => h.package === "path-to-regexp");
    expect(hit.path[0]).toBe("express");
    expect(hit.path.at(-1)).toBe("path-to-regexp");
    expect(hit.advisories.length).toBe(2);
  });

  it("returns a vulnerability with details and references", async () => {
    const r = await call("get_vulnerability", { id: "GHSA-c2qf-rxjj-qqgw" });
    expect(r.structuredContent).toMatchObject({ id: "GHSA-c2qf-rxjj-qqgw", severity: "high", fixedIn: expect.arrayContaining(["7.5.2"]) });
    expect(r.structuredContent?.details).toMatch(/\S/);
    expect(r.structuredContent?.references.every((u: unknown) => typeof u === "string")).toBe(true);
  });

  it("chooses a fix version", async () => {
    const patch = await call("choose_fix_version", { package: "semver", current: "7.5.1", advisories: ["GHSA-c2qf-rxjj-qqgw"] });
    expect(patch.structuredContent).toEqual({ version: "7.5.2", majorBump: false });
    const major = await call("choose_fix_version", { package: "jsonwebtoken", current: "8.5.1", advisories: ["GHSA-8cf7-32gw-wr33", "GHSA-hjrf-2m68-5959", "GHSA-qwph-4952-7xr6"] });
    expect(major.structuredContent).toMatchObject({ version: "9.0.0", majorBump: true });
  });

  it("returns release notes cut to the requested range", async () => {
    const r = await call("get_release_notes", { package: "semver", from: "7.5.1", to: "7.5.2" });
    expect(r.structuredContent).toMatchObject({ source: "CHANGELOG.md", truncated: false });
    expect(r.structuredContent?.text).toContain("fixed redos");
    expect(r.structuredContent?.text).not.toContain("older");
  });

  it("reports bad input and unknown advisories as tool errors", async () => {
    expect((await call("choose_fix_version", { package: "../etc", current: "1.0.0", advisories: [] })).isError).toBe(true);
    expect((await call("get_vulnerability", { id: "GHSA-nope-nope-nope" })).isError).toBe(true);
  });

  it("refuses a tarball URL on any other host, without fetching it", async () => {
    const evil = "https://evil.example.com/semver-7.5.2.tgz";
    const f = fixtureFetch({ "https://registry.npmjs.org/pkg": { name: "pkg", versions: { "2.0.0": { dist: { tarball: evil } } } } });
    const [c, s] = InMemoryTransport.createLinkedPair();
    await createOsvServer({ fetch: f }).connect(s);
    const other = new Client({ name: "t", version: "1" });
    await other.connect(c);
    const r = (await other.callTool({ name: "get_release_notes", arguments: { package: "pkg", from: "1.0.0", to: "2.0.0" } })) as Result;
    expect(r.isError).toBe(true);
    expect(r.content[0]?.text).toMatch(/evil\.example\.com/);
    expect(f.calls).not.toContain(evil);
    await other.close();
  });
});

describe("allowlistedFetch", () => {
  it("passes api.osv.dev and registry.npmjs.org and refuses everything else", async () => {
    const inner = fixtureFetch();
    const f = allowlistedFetch(inner);
    await f("https://registry.npmjs.org/semver");
    await f("https://api.osv.dev/v1/vulns/GHSA-c2qf-rxjj-qqgw");
    await f("https://registry.npmjs.org/semver/-/semver-7.5.2.tgz");
    for (const url of ["https://example.com/", "http://registry.npmjs.org/semver", "https://registry.npmjs.org.evil.com/x", "https://user@evil.com/", "file:///etc/passwd", "not a url"]) {
      await expect(f(url)).rejects.toThrow(/not allowed|invalid/i);
    }
    expect(inner.calls).toHaveLength(3);
  });
});

describe("timeouts and size caps", () => {
  const hang = (() => new Promise<Response>(() => {})) as unknown as typeof fetch;

  it("allowlistedFetch rejects a request that never resolves, with the short timeout for api calls and the long one for tarballs", async () => {
    const f = allowlistedFetch(hang, { timeoutMs: 30, tarballTimeoutMs: 400 });
    const t0 = Date.now();
    await expect(f("https://api.osv.dev/v1/query")).rejects.toThrow(/timed out after 30 ms/);
    expect(Date.now() - t0).toBeLessThan(300);
    await expect(f("https://registry.npmjs.org/a/-/a-1.0.0.tgz")).rejects.toThrow(/timed out after 400 ms/);
  });

  it("a stalled upstream makes scan_lockfile return a tool error", async () => {
    const [c, s] = InMemoryTransport.createLinkedPair();
    await createOsvServer({ fetch: hang, timeoutMs: 30 }).connect(s);
    const other = new Client({ name: "t", version: "1" });
    await other.connect(c);
    const r = (await other.callTool({ name: "scan_lockfile", arguments: { lockfile: fleetLockfile("svc-reports") } })) as Result;
    expect(r.isError).toBe(true);
    expect(r.content[0]?.text).toMatch(/timed out/);
    await other.close();
  });

  it("refuses a chunked tarball body over the cap without a content-length", async () => {
    const { MAX_TARBALL_BYTES } = await import("../dist/release-notes.js");
    const chunk = new Uint8Array(1024 * 1024);
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += chunk.length;
        controller.enqueue(chunk);
      },
    });
    const url = "https://registry.npmjs.org/pkg/-/pkg-2.0.0.tgz";
    const f = fixtureFetch({ "https://registry.npmjs.org/pkg": { name: "pkg", versions: { "2.0.0": { dist: { tarball: url } } } } });
    const inner = async (input: string | URL | Request, init?: RequestInit) => (String(input) === url ? new Response(body) : f(input, init));
    const [c, s] = InMemoryTransport.createLinkedPair();
    await createOsvServer({ fetch: inner as typeof fetch }).connect(s);
    const other = new Client({ name: "t", version: "1" });
    await other.connect(c);
    const r = (await other.callTool({ name: "get_release_notes", arguments: { package: "pkg", from: "1.0.0", to: "2.0.0" } })) as Result;
    expect(r.isError).toBe(true);
    expect(r.content[0]?.text).toMatch(/byte limit/);
    expect(sent).toBeLessThan(MAX_TARBALL_BYTES + 8 * chunk.length);
    await other.close();
  });
});
