import { describe, expect, it } from "vitest";
import { getReleaseNotes, readTarEntry, sliceChangelog } from "../dist/release-notes.js";
import { fixtureFetch, tarball } from "./fixtures.js";

const CHANGELOG = ["# Changelog", "", "## 3.0.0", "- breaking thing", "", "### Bug Fixes", "- a fix", "", "## 2.0.0", "- two", "", "## 1.1.0", "- minor", "", "## 1.0.0", "- first", ""].join("\n");

describe("readTarEntry", () => {
  it("reads a file from a gzip tarball", async () => {
    const tgz = await tarball({ "package/package.json": "{}", "package/CHANGELOG.md": "hello" });
    expect(readTarEntry(tgz, /^package\/changelog\.md$/i)).toBe("hello");
    expect(readTarEntry(tgz, /^package\/nothing$/)).toBeUndefined();
  });
});

describe("sliceChangelog", () => {
  it("keeps the sections after `from` up to and including `to`", () => {
    const out = sliceChangelog(CHANGELOG, "1.0.0", "2.0.0");
    expect(out).toContain("## 2.0.0");
    expect(out).toContain("## 1.1.0");
    expect(out).not.toContain("## 3.0.0");
    expect(out).not.toContain("## 1.0.0");
  });
  it("keeps sub-headings inside a section", () => expect(sliceChangelog(CHANGELOG, "2.0.0", "3.0.0")).toContain("### Bug Fixes"));
  it("returns the whole text when no heading carries a version", () => expect(sliceChangelog("# Readme\nhello", "1.0.0", "2.0.0")).toBe("# Readme\nhello"));
});

const TARBALL_URL = "https://registry.npmjs.org/pkg/-/pkg-2.0.0.tgz";
const pack = { name: "pkg", versions: { "2.0.0": { dist: { tarball: TARBALL_URL } } } };

describe("getReleaseNotes", () => {
  it("reads CHANGELOG.md from the target version's tarball", async () => {
    const f = fixtureFetch({ "https://registry.npmjs.org/pkg": pack, [TARBALL_URL]: await tarball({ "package/CHANGELOG.md": CHANGELOG, "package/README.md": "readme" }) });
    const r = await getReleaseNotes(f, { package: "pkg", from: "1.0.0", to: "2.0.0" });
    expect(r.source).toBe("CHANGELOG.md");
    expect(r.truncated).toBe(false);
    expect(r.text).toContain("## 1.1.0");
    expect(r.text).not.toContain("## 3.0.0");
  });
  it("falls back to README.md, then to none", async () => {
    const readme = fixtureFetch({ "https://registry.npmjs.org/pkg": pack, [TARBALL_URL]: await tarball({ "package/README.md": "# pkg\nusage" }) });
    expect(await getReleaseNotes(readme, { package: "pkg", from: "1.0.0", to: "2.0.0" })).toEqual({ text: "# pkg\nusage", source: "README.md", truncated: false });
    const none = fixtureFetch({ "https://registry.npmjs.org/pkg": pack, [TARBALL_URL]: await tarball({ "package/index.js": "x" }) });
    expect(await getReleaseNotes(none, { package: "pkg", from: "1.0.0", to: "2.0.0" })).toEqual({ text: "", source: "none", truncated: false });
  });
  it("cuts the text at 20,000 characters", async () => {
    const f = fixtureFetch({ "https://registry.npmjs.org/pkg": pack, [TARBALL_URL]: await tarball({ "package/README.md": "x".repeat(30_000) }) });
    const r = await getReleaseNotes(f, { package: "pkg", from: "1.0.0", to: "2.0.0" });
    expect(r.text).toHaveLength(20_000);
    expect(r.truncated).toBe(true);
  });
  it("rejects a version the registry does not have", async () => {
    const f = fixtureFetch({ "https://registry.npmjs.org/pkg": pack });
    await expect(getReleaseNotes(f, { package: "pkg", from: "1.0.0", to: "9.9.9" })).rejects.toThrow(/9\.9\.9/);
  });
});
