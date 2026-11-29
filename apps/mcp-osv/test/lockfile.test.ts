import { describe, expect, it } from "vitest";
import { parseLockfile } from "../dist/lockfile.js";
import { fleetLockfile } from "./fixtures.js";

const lockWith = (deps: Record<string, string>) =>
  [
    "lockfileVersion: '9.0'",
    "importers:",
    "  .:",
    "    dependencies:",
    ...Object.entries(deps).flatMap(([name, spec]) => [`      ${name}:`, `        specifier: ${spec}`, `        version: ${spec}`]),
    "packages: {}",
    "snapshots: {}",
    "",
  ].join("\n");

describe("parseLockfile", () => {
  it("separates direct dependencies from transitive ones", () => {
    const r = parseLockfile(fleetLockfile("svc-auth"));
    expect(r.direct.map((d) => d.name)).toContain("jsonwebtoken");
    expect(r.all.find((p) => p.name === "jws")?.path).toEqual(["jsonwebtoken", "jws"]);
    expect(r.all.find((p) => p.name === "jwa")?.path).toEqual(["jsonwebtoken", "jws", "jwa"]);
    expect(r.all.find((p) => p.name === "jsonwebtoken")).toMatchObject({ version: "8.5.1", path: ["jsonwebtoken"] });
  });

  it("skips entries that are not registry semver versions", () => {
    const r = parseLockfile(lockWith({ a: "workspace:*", b: "link:../b", c: "github:x/y#abc", d: "https://x/y.tgz" }));
    expect(r.direct).toEqual([]);
    expect(r.skipped.map((s) => s.name).sort()).toEqual(["a", "b", "c", "d"]);
    expect(r.skipped.find((s) => s.name === "b")).toMatchObject({ spec: "link:../b" });
    expect(r.skipped.every((s) => s.reason.length > 0)).toBe(true);
  });

  it("keeps registry entries next to skipped ones and strips peer suffixes", () => {
    const text = [
      "lockfileVersion: '9.0'",
      "importers:",
      "  .:",
      "    dependencies:",
      "      ok: { specifier: ^1.0.0, version: 1.2.3(peer@2.0.0) }",
      "      local: { specifier: 'workspace:*', version: 'link:../local' }",
      "    devDependencies:",
      "      tool: { specifier: 3.0.0, version: 3.0.0 }",
      "snapshots:",
      "  ok@1.2.3(peer@2.0.0):",
      "    dependencies:",
      "      leaf: 0.1.0",
      "      aliased: npm:other@1.0.0",
      "  leaf@0.1.0: {}",
      "",
    ].join("\n");
    const r = parseLockfile(text);
    expect(r.direct.map((d) => `${d.name}@${d.version}`)).toEqual(["ok@1.2.3", "tool@3.0.0"]);
    expect(r.all.find((p) => p.name === "leaf")?.path).toEqual(["ok", "leaf"]);
    expect(r.skipped.map((s) => s.name).sort()).toEqual(["aliased", "local"]);
  });

  it("does not loop on dependency cycles and tolerates an empty file", () => {
    const text = [
      "lockfileVersion: '9.0'",
      "importers:",
      "  .:",
      "    dependencies:",
      "      a: { specifier: 1.0.0, version: 1.0.0 }",
      "snapshots:",
      "  a@1.0.0:",
      "    dependencies: { b: 1.0.0 }",
      "  b@1.0.0:",
      "    dependencies: { a: 1.0.0 }",
      "",
    ].join("\n");
    expect(parseLockfile(text).all.map((p) => p.name).sort()).toEqual(["a", "b"]);
    expect(parseLockfile("")).toEqual({ direct: [], all: [], skipped: [] });
  });
});
