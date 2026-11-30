import { describe, expect, it } from "vitest";
import { checkDiffPolicy } from "../dist/index.js";

/** A unified diff that adds `lines` lines to `path`. */
function diff(path: string, lines: number, body?: string[]): string {
  const added = body ?? Array.from({ length: lines }, (_, i) => `export const v${i} = ${i};`);
  return [`diff --git a/${path} b/${path}`, "index 1111111..2222222 100644", `--- a/${path}`, `+++ b/${path}`, `@@ -1,1 +1,${added.length + 1} @@`, " const keep = 1;", ...added.map((l) => `+${l}`), ""].join("\n");
}
const PKG = JSON.stringify({ name: "svc-auth", dependencies: { jsonwebtoken: "9.0.0" }, devDependencies: { "@types/node": "24.0.0" } });

describe("checkDiffPolicy", () => {
  it("accepts a small change to the service's source", () => expect(checkDiffPolicy(diff("svc-auth/src/token.ts", 6), "svc-auth", 40).ok).toBe(true));

  it("reports the files and the changed-line count, and that imports went unchecked without package.json", () => {
    const d = [
      "--- a/svc-auth/src/token.ts",
      "+++ b/svc-auth/src/token.ts",
      "@@ -1,3 +1,3 @@",
      " a",
      "-b",
      "+c",
      " d",
      "--- a/svc-auth/src/keys.ts",
      "+++ b/svc-auth/src/keys.ts",
      "@@ -10,2 +10,3 @@",
      " x",
      "+y",
      " z",
      "\\ No newline at end of file",
    ].join("\n");
    expect(checkDiffPolicy(d, "svc-auth", 40)).toEqual({ ok: true, files: ["svc-auth/src/keys.ts", "svc-auth/src/token.ts"], lines: 3, unchecked: ["imports"] });
    expect(checkDiffPolicy(d, "svc-auth", 40, PKG)).toEqual({ ok: true, files: ["svc-auth/src/keys.ts", "svc-auth/src/token.ts"], lines: 3 });
  });

  it.each([
    ["svc-auth/test/token.test.ts", "touches a test file"],
    ["svc-auth/src/token.spec.ts", "touches a test file"],
    ["svc-auth/package.json", "touches package.json"],
    ["svc-auth/src/package.json", "touches package.json"],
    ["svc-auth/pnpm-lock.yaml", "touches the lockfile"],
    [".github/workflows/ci.yml", "touches CI"],
    ["CODEOWNERS", "touches CODEOWNERS"],
    [".github/CODEOWNERS", "touches CODEOWNERS"],
    ["svc-other/src/a.ts", "outside the service"],
    ["svc-auth/.npmrc", "outside the service"],
    ["svc-auth/src/../../etc/passwd", "not allowed"],
    ["svc-auth/src/data.bin", "not a source file"],
  ])("refuses %s", (path, reason) => expect(checkDiffPolicy(diff(path, 2), "svc-auth", 40)).toMatchObject({ ok: false, violations: [expect.stringContaining(reason)] }));

  it("refuses a file created at an outside path", () => {
    const d = ["--- /dev/null", "+++ b/svc-auth/test/new.test.ts", "@@ -0,0 +1,1 @@", "+x", ""].join("\n");
    expect(checkDiffPolicy(d, "svc-auth", 40)).toMatchObject({ ok: false, violations: [expect.stringContaining("touches a test file")] });
  });

  it("refuses a patch that deletes a file, plain or git style", () => {
    const plain = ["--- a/svc-auth/src/old.ts", "+++ /dev/null", "@@ -1,1 +0,0 @@", "-export const x = 1;", ""].join("\n");
    const git = ["diff --git a/svc-auth/src/old.ts b/svc-auth/src/old.ts", "deleted file mode 100644", "--- a/svc-auth/src/old.ts", "+++ /dev/null", "@@ -1,1 +0,0 @@", "-export const x = 1;", ""].join("\n");
    for (const d of [plain, git]) expect(checkDiffPolicy(d, "svc-auth", 40)).toMatchObject({ ok: false, violations: [expect.stringContaining("svc-auth/src/old.ts: the patch deletes the file")] });
  });

  it("refuses more than maxLines changed lines", () => {
    expect(checkDiffPolicy(diff("svc-auth/src/token.ts", 40), "svc-auth", 40).ok).toBe(true);
    expect(checkDiffPolicy(diff("svc-auth/src/token.ts", 41), "svc-auth", 40)).toMatchObject({ ok: false, violations: [expect.stringContaining("41 lines")] });
  });

  it("refuses a new import of a package not in package.json", () => {
    const d = diff("svc-auth/src/token.ts", 0, ['import axios from "axios";', 'const x = require("@evil/pkg/sub");', 'import jwt from "jsonwebtoken";', 'import { readFile } from "node:fs/promises";', 'import path from "path";', 'import { k } from "./keys.js";', 'export * from "lodash/fp";']);
    const r = checkDiffPolicy(d, "svc-auth", 40, PKG);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.violations).toHaveLength(3);
    expect(r.violations.join("\n")).toMatch(/imports axios, which is not a dependency/);
    expect(r.violations.join("\n")).toMatch(/@evil\/pkg/);
    expect(r.violations.join("\n")).toMatch(/lodash/);
    expect(r).not.toHaveProperty("unchecked");
  });

  it("skips the import check without package.json and says so, even on refusal", () => {
    const r = checkDiffPolicy(diff("svc-auth/package.json", 1, ['import axios from "axios";']), "svc-auth", 40);
    expect(r).toEqual({ ok: false, violations: [expect.stringContaining("touches package.json")], unchecked: ["imports"] });
  });

  it("refuses a package.json that does not parse", () =>
    expect(checkDiffPolicy(diff("svc-auth/src/a.ts", 1), "svc-auth", 40, "{nope")).toMatchObject({ ok: false, violations: [expect.stringContaining("package.json does not parse")] }));

  it.each([
    ["an empty diff", ""],
    ["prose", "please apply this change to the token file"],
    ["a hunk whose counts don't match", ["--- a/svc-auth/src/a.ts", "+++ b/svc-auth/src/a.ts", "@@ -1,2 +1,2 @@", "+x"].join("\n")],
    ["a hunk before any header", ["@@ -1,1 +1,1 @@", "-a", "+b"].join("\n")],
    ["an Index: line, which patch may read as a file name", ["Index: ../../etc/passwd", "--- a/svc-auth/src/a.ts", "+++ b/svc-auth/src/a.ts", "@@ -1 +1 @@", "-a", "+b"].join("\n")],
    ["a rename", ["diff --git a/svc-auth/src/a.ts b/svc-auth/src/b.ts", "similarity index 100%", "rename from svc-auth/src/a.ts", "rename to svc-auth/src/b.ts"].join("\n")],
    ["a symlink", ["diff --git a/svc-auth/src/l.ts b/svc-auth/src/l.ts", "new file mode 120000", "--- /dev/null", "+++ b/svc-auth/src/l.ts", "@@ -0,0 +1 @@", "+/etc/passwd"].join("\n")],
    ["a binary patch", ["diff --git a/svc-auth/src/a.ts b/svc-auth/src/a.ts", "GIT binary patch", "literal 0"].join("\n")],
    ["mismatched old and new paths", ["--- a/svc-auth/src/a.ts", "+++ b/svc-auth/src/b.ts", "@@ -1 +1 @@", "-a", "+b"].join("\n")],
    ["a quoted path", ['--- "a/svc-auth/src/a b.ts"', '+++ "b/svc-auth/src/a b.ts"', "@@ -1 +1 @@", "-a", "+b"].join("\n")],
  ])("refuses %s as a diff that does not parse", (_, d) => expect(checkDiffPolicy(d, "svc-auth", 40)).toMatchObject({ ok: false, violations: [expect.stringContaining("does not parse")] }));
});
